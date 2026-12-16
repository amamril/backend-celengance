const db = require('../config/database');
const { analyzePersonality } = require('../services/personalityService');
const {
    analyzeFinancialSituation
} = require('../services/financialService');
const {
    analyzeWithAI,
    chatWithAI,
    scoreFinancialHealthWithAI,
    extractTransactionFromReceipt
} = require('../services/aiService');
const { extractAiAllocationQuality } = require('../services/aiReviewService');
const {
    calculateAllocation,
    parseAiResponse
} = require('../services/allocationService');

function isAiTokenBudgetError(error) {
    return error && error.code === 'AI_TOKEN_BUDGET_EXCEEDED';
}

function getFinancialHealthCategory(score) {
    if (score >= 90) return 'Excellent';
    if (score >= 70) return 'Good';
    if (score >= 50) return 'Fair';
    return 'At Risk';
}

function parseReceiptAmount(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.max(0, Math.round(value));
    }
    const digits = String(value ?? '').replace(/\D/g, '');
    const amount = Number(digits);
    return Number.isSafeInteger(amount) ? amount : 0;
}

async function persistMonthlyAllocation(
    userId,
    year,
    month,
    proposedAllocation,
    aiSource,
    aiQuality
) {
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        await connection.query(
            `INSERT IGNORE INTO ai_monthly_allocations
                (user_id, allocation_year, allocation_month, needs_percent, savings_percent,
                 invest_percent, needs_amount, savings_amount, invest_amount, applied,
                 ai_source, raw_needs_percent, raw_savings_percent, raw_invest_percent,
                 raw_percentages_valid, allocation_reasoning, review_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
            [
                userId,
                year,
                month,
                proposedAllocation.needs.percentage,
                proposedAllocation.savings.percentage,
                proposedAllocation.invest.percentage,
                proposedAllocation.needs.amount,
                proposedAllocation.savings.amount,
                proposedAllocation.invest.amount,
                aiSource,
                aiQuality.rawNeedsPercent,
                aiQuality.rawSavingsPercent,
                aiQuality.rawInvestPercent,
                Number(aiQuality.rawPercentagesValid),
                aiQuality.allocationReasoning,
                aiSource === 'ai' ? 'pending' : 'not_applicable'
            ]
        );

        const [allocationRows] = await connection.query(
            `SELECT * FROM ai_monthly_allocations
             WHERE user_id = ? AND allocation_year = ? AND allocation_month = ?
             FOR UPDATE`,
            [userId, year, month]
        );
        const allocation = allocationRows[0];

        if (Number(allocation.applied) === 0) {
            await connection.query(
                'UPDATE ai_monthly_allocations SET applied = 1 WHERE id = ?',
                [allocation.id]
            );
        }

        const [contributions] = await connection.query(
            `SELECT c.goal_id, g.name AS goal_name, c.amount
             FROM ai_goal_contributions c
             JOIN savings_goals g ON g.id = c.goal_id
             WHERE c.allocation_id = ?
             ORDER BY g.deadline ASC, g.id ASC`,
            [allocation.id]
        );
        const contributionsTotal = contributions.reduce(
            (total, contribution) => total + Number(contribution.amount),
            0
        );
        await connection.commit();

        return {
            month: Number(allocation.allocation_month),
            year: Number(allocation.allocation_year),
            needs: {
                percentage: Number(allocation.needs_percent),
                amount: Number(allocation.needs_amount)
            },
            savings: {
                percentage: Number(allocation.savings_percent),
                amount: Number(allocation.savings_amount)
            },
            remaining_savings_amount: Math.max(
                Number(allocation.savings_amount) - contributionsTotal,
                0
            ),
            invest: {
                percentage: Number(allocation.invest_percent),
                amount: Number(allocation.invest_amount)
            },
            goal_contributions: contributions.map((contribution) => ({
                goal_id: Number(contribution.goal_id),
                goal_name: contribution.goal_name,
                amount: Number(contribution.amount)
            }))
        };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

exports.extractReceiptTransaction = async (req, res) => {
    const receiptText = req.body?.text;
    if (
        typeof receiptText !== 'string' ||
        receiptText.trim().length < 5 ||
        receiptText.length > 12000
    ) {
        return res.status(400).json({
            success: false,
            message: 'Receipt text must be between 5 and 12000 characters'
        });
    }

    let categories;
    try {
        const [categoryRows] = await db.query(
            "SELECT name FROM categories WHERE type = 'expense' ORDER BY name"
        );
        categories = categoryRows.map((row) => row.name);
    } catch (error) {
        console.error('AI analysis error:', error);
        const tokenBudgetExceeded = isAiTokenBudgetError(error);

        return res.status(tokenBudgetExceeded ? 413 : 500).json({
            success: false,
            message: tokenBudgetExceeded
                ? error.message
                : 'Failed to analyze financial data with AI'
        });
    }
};

exports.analyzeFinance = async (req, res) => {
    try {
        const {
            income,
            expenses,
            current_savings,
            current_investments,
            goals
        } = req.body;

        if (income === undefined) {
            return res.status(400).json({
                success: false,
                message: 'Income is required'
            });
        }

        const analysis = analyzeFinancialSituation({
            income,
            expenses,
            current_savings,
            current_investments,
            goals
        });

        return res.status(200).json({
            success: true,
            data: analysis
        });
    } catch (error) {
        console.error('Financial analysis error:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to analyze financial data'
        });
    }
};

// get financial advice 
exports.getFinancialAdvice = async (req, res) => {
    try {
        const userId = req.user.id; // Assuming you have user ID in the request object
        const [periodRows] = await db.query(
            'SELECT YEAR(CURDATE()) AS year, MONTH(CURDATE()) AS month'
        );
        const { year, month } = periodRows[0];
        const [summary] = await db.query(
            `SELECT type, COALESCE(SUM(amount), 0) AS total
             FROM transactions
             WHERE user_id = ? AND YEAR(transaction_date) = ? AND MONTH(transaction_date) = ?
             GROUP BY type`,
            [userId, year, month]
        );
        
        let income = 0;
        let expense = 0;

        summary.forEach(item => {
            if (item.type === 'income') {
                income = Number(item.total);
            }

            if (item.type === 'expense') {
                expense = Number(item.total);
            }
        });

        const [profiles] = await db.query(
            `SELECT income, daily_expense, biggest_expense, consumption_habit
             FROM financial_profiles WHERE user_id = ?`,
            [userId]
        );
        const profile = profiles[0] || {};
        const monthlyIncomeFromTransactions = income;
        const monthlyIncome = Number(profile.income) || monthlyIncomeFromTransactions;
        const monthlyExpense = expense;
        if (monthlyIncome > 0) income = monthlyIncome;
        expense = monthlyExpense;
        const balance = income - expense;

        // expense by category
        const [categories] = await db.query(
            `SELECT c.name AS category, SUM(t.amount) AS total
             FROM transactions t
             JOIN categories c ON t.category_id = c.id
             WHERE t.user_id = ? AND t.type = 'expense'
               AND YEAR(t.transaction_date) = ? AND MONTH(t.transaction_date) = ?
             GROUP BY c.id, c.name
             ORDER BY total DESC`,
            [userId, year, month]
        );

        // Budget
        const [budget] = await db.query('SELECT b.amount AS budget_amount, c.name AS category FROM budgets b JOIN categories c ON b.category_id = c.id WHERE b.user_id = ? AND b.month = ? AND b.year = ?', [userId, month, year]);

        //Savings Goals
        const [goals] = await db.query('SELECT id, name, target_amount, current_amount, deadline FROM savings_goals WHERE user_id = ? ORDER BY deadline ASC', [userId]);

        const financialAnalysis = analyzeFinancialSituation({
            income: monthlyIncome,
            expenses: monthlyExpense,
            current_savings: goals.reduce(
                (total, goal) => total + Number(goal.current_amount || 0),
                0
            ),
            current_investments: 0,
            goals
        });

        //generate advice
        const advice = [];

        if (income === 0) {
            advice.push({
                type: 'warning',
                title: 'No Income Recorded',
                message: 'You have no income recorded. Consider adding your income to get better financial insights.'
            });
        }

        // Expense > income
        if (expense > income && income > 0) {

            advice.push({
                type: "warning",
                title: "Your expenses exceed your income",
                message:
                    "Your current expenses are higher than your recorded income. Consider reducing non-essential spending."
            });
        }


        // Expense > 80%
        else if (
            income > 0 &&
            expense > income * 0.8
        ) {

            advice.push({
                type: "warning",
                title: "You're spending most of your income",
                message:
                    "More than 80% of your income has been spent. Try to leave some room for savings."
            });
        }


        // Healthy spending
        if (
            income > 0 &&
            expense < income * 0.5
        ) {

            advice.push({
                type: "positive",
                title: "Your spending is under control",
                message:
                    "You are currently spending less than half of your income. This is a good opportunity to increase your savings."
            });
        }


        // =========================
        // 6. CATEGORY ANALYSIS
        // =========================

        if (categories.length > 0 && income > 0) {

            const highest = categories[0];

            if (Number(highest.total) > income * 0.3) {

                advice.push({
                    type: "category",
                    title: `High spending on ${highest.category}`,
                    message:
                        `Your ${highest.category} spending is Rp${Number(highest.total).toLocaleString("id-ID")}. Consider setting a stricter budget for this category.`
                });
            }
        }


        // =========================
        // 7. BUDGET ANALYSIS
        // =========================

        const budgetAnalysis = budget.map(budget => {

            const categoryData =
                categories.find(
                    item =>
                        item.category === budget.category
                );

            const spent =
                categoryData
                    ? Number(categoryData.total)
                    : 0;

            const budgetAmount =
                Number(budget.budget_amount);

            return {
                category: budget.category,
                budget: budgetAmount,
                spent,
                remaining:
                    budgetAmount - spent,
                exceeded:
                    spent > budgetAmount
            };
        });


        budgetAnalysis.forEach(item => {

            if (item.exceeded) {

                advice.push({
                    type: "budget",
                    title: `${item.category} budget exceeded`,
                    message:
                        `You have exceeded your ${item.category} budget by Rp${Math.abs(item.remaining).toLocaleString("id-ID")}.`
                });
            }
        });


        // =========================
        // 8. SAVINGS RECOMMENDATION
        // =========================

        let recommendedSaving = 0;

        if (monthlyIncome > 0) {

            recommendedSaving =
            Math.round(monthlyIncome * 0.2);
        }

        let aiInsights = null;
        let aiError = null;
        try {
            aiInsights = await analyzeWithAI({
                financial_summary: {
                    period: `${year}-${String(month).padStart(2, '0')}`,
                    income: monthlyIncome,
                    expense: monthlyExpense,
                    balance: monthlyIncome - monthlyExpense
                },
                financial_profile: {
                    monthly_income: monthlyIncome,
                    reported_daily_expense: Number(profile.daily_expense || 0),
                    biggest_expense: profile.biggest_expense || null,
                    consumption_habit: profile.consumption_habit || null
                },
                monthly_budget_context: {
                    income: monthlyIncome,
                    expense: monthlyExpense,
                    month,
                    year
                },
                spending_by_category: categories,
                budgets: budgetAnalysis,
                savings_goals: goals,
                financial_analysis: financialAnalysis,
                recommended_monthly_saving: recommendedSaving,
                advice
            });
        } catch (error) {
            console.error('AI insight generation failed:', error);
            aiError = isAiTokenBudgetError(error)
                ? error.message
                : error && error.code === 'AI_NOT_CONFIGURED'
                ? 'AI is not configured on the server. Set the DEEPSEEK_API_KEY environment variable.'
                : 'AI analysis is temporarily unavailable';
        }

        const aiQuality = extractAiAllocationQuality(aiInsights);
        const aiSource = aiInsights === null ? 'fallback' : 'ai';
        const proposedAllocation = calculateAllocation(monthlyIncome, parseAiResponse(aiInsights));
        const aiAllocation = await persistMonthlyAllocation(
            userId,
            year,
            month,
            proposedAllocation,
            aiSource,
            aiQuality
        );


        // =========================
        // RESPONSE
        // =========================

        res.json({
            success: true,

            data: {

                financial_summary: {
                    income,
                    expense,
                    balance
                },

                spending_by_category:
                    categories,

                budgets:
                    budgetAnalysis,

                savings_goals:
                    goals,

                financial_analysis: financialAnalysis,

                ai_insights: aiInsights,

                ai_error: aiError,

                ai_allocation: aiAllocation,

                recommended_monthly_saving:
                    Math.round(monthlyIncome * 0.2),

                advice
            }
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Failed to generate financial advice"
        });
    }
};

exports.chatBot = async (req, res) => {
    try {

        const userId = req.user.id;
        const { message } = req.body;

        if (!message) {
            return res.status(400).json({
                success: false,
                message: "Message is required"
            });
        }

        const [profiles] = await db.query(
            `
            SELECT *
            FROM financial_profiles
            WHERE user_id = ?
            `,
            [userId]
        );

        const profile =
            profiles.length > 0
                ? profiles[0]
                : {};

        const [goals] = await db.query(
            `SELECT name, target_amount, current_amount, deadline
             FROM savings_goals
             WHERE user_id = ?
             ORDER BY deadline ASC`,
            [userId]
        );

        const [transactions] = await db.query(
            `SELECT t.type, t.amount, t.description, t.transaction_date,
                    c.name AS category
             FROM transactions t
             JOIN categories c ON c.id = t.category_id
             WHERE t.user_id = ?
             ORDER BY t.transaction_date DESC
             LIMIT 100`,
            [userId]
        );

        const [summaryRows] = await db.query(
            `SELECT type, COALESCE(SUM(amount), 0) AS total
             FROM transactions
             WHERE user_id = ?
             GROUP BY type`,
            [userId]
        );

        const income = Number(summaryRows.find((row) => row.type === 'income')?.total || 0);
        const expenses = Number(summaryRows.find((row) => row.type === 'expense')?.total || 0);

        const aiReply = await chatWithAI(
            {
                profile,
                financial_summary: {
                    income,
                    expenses,
                    balance: income - expenses
                },
                recent_transactions: transactions,
                savings_goals: goals
            },
            message
        );

        res.json({
            success: true,
            reply: aiReply
        });

    } catch (error) {

        console.error(error);
        const tokenBudgetExceeded = isAiTokenBudgetError(error);

        if (error && error.code === 'AI_NOT_CONFIGURED') {
            return res.status(503).json({
                success: false,
                message: 'DeepSeek is not configured on the server. Set DEEPSEEK_API_KEY.'
            });
        }

        if (error && error.code === 'model_not_found') {
            return res.status(503).json({
                success: false,
                message: 'Provider AI menolak nama model. Pastikan DEEPSEEK_MODEL didukung oleh DEEPSEEK_BASE_URL yang aktif di Railway.'
            });
        }

        res.status(tokenBudgetExceeded ? 413 : 500).json({
            success: false,
            message: tokenBudgetExceeded ? error.message : "Chatbot error"
        });

    }
};
exports.extractReceipt = async (req, res) => {
    try {

        const { image_base64, mime_type } = req.body;
        console.log("Image exists:", !!image_base64);


        if (!image_base64) {
            return res.status(400).json({
                success: false,
                message: 'Receipt image is required'
            });
        }

        const rawResult = await extractTransactionFromReceipt(
            image_base64,
            mime_type || 'image/jpeg'
        );
        
        console.log(rawResult);

        let transaction;
        try {
            const cleanedResult = rawResult
                .trim()
                .replace(/^```(?:json)?\s*/i, '')
                .replace(/\s*```$/i, '');
            const jsonStart = cleanedResult.indexOf('{');
            const jsonEnd = cleanedResult.lastIndexOf('}');
            if (jsonStart < 0 || jsonEnd < jsonStart) {
                throw new Error('Receipt response did not contain JSON');
            }
            transaction = JSON.parse(cleanedResult.slice(jsonStart, jsonEnd + 1));
            if (!transaction || typeof transaction !== 'object' || Array.isArray(transaction)) {
                throw new Error('Receipt response was not a JSON object');
            }
        } catch (error) {
                console.error("OCR ERROR:");
                console.error(error);
            return res.status(502).json({
                success: false,
                message: 'AI could not parse the receipt'
            });
        }

        transaction.name = String(transaction.name || '').trim();
        transaction.amount = parseReceiptAmount(transaction.amount);
        transaction.suggested_type =
            transaction.suggested_type === 'income' ? 'income' : 'expense';
        const categoryAliases = {
            food: 'Food',
            makanan: 'Food',
            transportation: 'Transportation',
            transportasi: 'Transportation',
            entertainment: 'Entertainment',
            hiburan: 'Entertainment',
            shopping: 'Shopping',
            belanja: 'Shopping',
            bills: 'Bills',
            salary: 'Salary',
            gaji: 'Salary',
            other: 'Other'
        };
        transaction.category =
            categoryAliases[String(transaction.category || '').toLowerCase()] ||
            'Other';

        return res.json({
            success: true,
            data: transaction
        });
    } catch (error) {
        console.error('Receipt extraction error:', error);
        const tokenBudgetExceeded = isAiTokenBudgetError(error);
        if (error && error.code === 'AI_NOT_CONFIGURED') {
            return res.status(503).json({
                success: false,
                message: 'DeepSeek receipt scanning is not configured. Set DEEPSEEK_API_KEY.'
            });
        }
        if (error && error.code === 'model_not_found') {
            return res.status(503).json({
                success: false,
                message: 'Provider AI menolak nama model. Pastikan DEEPSEEK_MODEL didukung oleh DEEPSEEK_BASE_URL yang aktif di Railway.'
            });
        }
        return res.status(tokenBudgetExceeded ? 413 : 500).json({
            success: false,
            message: tokenBudgetExceeded
                ? error.message
                : 'Failed to read receipt'
        });
    }
};
exports.getPersonalityAnalysis = async (req, res) => {
    try {
        const userId = req.user.id;

        const [profiles] = await db.query(
            `SELECT * FROM financial_profiles WHERE user_id = ?`,
            [userId]
        );

        if (profiles.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Financial profile not found"
            });
        }

        const profile = profiles[0];

        const [goals] = await db.query(
            `SELECT * FROM savings_goals WHERE user_id = ?`,
            [userId]
        );

        const result = analyzePersonality(
            profile.income,
            profile.daily_expense,
            goals.length
        );

        res.status(200).json({
            success: true,
            data: result
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Personality analysis failed"
        });
    }
};
exports.getFinancialHealth = async (req, res) => {
    try {
        const userId = req.user.id;

        const [summaryRows] = await db.query(
            `SELECT type, COALESCE(SUM(amount), 0) AS total
             FROM transactions
             WHERE user_id = ?
             GROUP BY type`,
            [userId]
        );

        const income = Number(
            summaryRows.find(
                row => row.type === 'income'
            )?.total || 0
        );

        const expense = Number(
            summaryRows.find(
                row => row.type === 'expense'
            )?.total || 0
        );

        const [goals] = await db.query(
            `SELECT *
             FROM savings_goals
             WHERE user_id = ?`,
            [userId]
        );

        const analysis =
            analyzeFinancialSituation({
                income,
                expenses: expense,
                goals
            });

        const score = await scoreFinancialHealthWithAI(analysis);

        return res.status(200).json({
            success: true,
            data: {
                score,
                category: getFinancialHealthCategory(score),
                financial_status: analysis.financial_status
            }
        });

    } catch (error) {

        console.error(error);

        if (error && error.code === 'AI_NOT_CONFIGURED') {
            return res.status(503).json({
                success: false,
                message: 'Financial health AI is not configured on the server.'
            });
        }

        if (error && error.code === 'model_not_found') {
            return res.status(503).json({
                success: false,
                message: 'The configured AI provider does not support the selected model.'
            });
        }

        if (error && error.code === 'AI_INVALID_HEALTH_RESPONSE') {
            return res.status(502).json({
                success: false,
                message: 'AI returned an invalid financial health score.'
            });
        }

        return res.status(500).json({
            success: false,
            message:
                'Failed to generate financial health'
        });
    }
};
