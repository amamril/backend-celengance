const bcrypt = require('bcryptjs');
const db = require('../config/database');

const ACCOUNT_STATUSES = new Set(['active', 'suspended', 'blocked']);
const REVIEW_STATUSES = new Set(['approved', 'flagged']);

function parseUserId(value) {
    const userId = Number(value);
    return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
}

function normalizeMember(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { error: 'Member details are required' };
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!name || name.length > 100) {
        return { error: 'Name must contain 1 to 100 characters' };
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 255) {
        return { error: 'A valid email address is required' };
    }
    return { name, email };
}

exports.getDashboard = async (req, res) => {
    try {
        const [[memberCounts]] = await db.query(
            `SELECT
                COUNT(*) AS total_members,
                SUM(status = 'active') AS active_members,
                SUM(status = 'suspended') AS suspended_members,
                SUM(status = 'blocked') AS blocked_members
             FROM users
             WHERE role = 'user'`
        );
        const [[activeToday]] = await db.query(
            `SELECT COUNT(*) AS total
             FROM user_activity_daily activity
             JOIN users u ON u.id = activity.user_id
             WHERE activity.activity_date = CURDATE()
               AND u.role = 'user'
               AND u.status = 'active'`
        );
        const [[planCounts]] = await db.query(
            `SELECT COUNT(*) AS total
             FROM savings_goals g
             JOIN users u ON u.id = g.user_id
             WHERE u.role = 'user'
               AND u.status = 'active'
               AND g.current_amount < g.target_amount
               AND (g.deadline IS NULL OR g.deadline >= CURDATE())`
        );
        const [[goalSuccess]] = await db.query(
            `SELECT
                COUNT(DISTINCT g.user_id) AS members_with_goals,
                COUNT(DISTINCT CASE
                    WHEN g.current_amount >= g.target_amount THEN g.user_id
                END) AS members_with_completed_goal
             FROM savings_goals g
             JOIN users u ON u.id = g.user_id
             WHERE u.role = 'user'
               AND u.status = 'active'`
        );
        const [[reviewCounts]] = await db.query(
            `SELECT
                SUM(review_status = 'pending') AS pending,
                SUM(review_status = 'flagged') AS flagged
            FROM ai_monthly_allocations
            WHERE ai_source = 'ai'`
        );
        const [activityRows] = await db.query(
            `SELECT
                DATE_FORMAT(activity.activity_date, '%Y-%m-%d') AS activity_date,
                COUNT(*) AS active_members
             FROM user_activity_daily activity
             JOIN users u ON u.id = activity.user_id
             WHERE activity.activity_date >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
               AND u.role = 'user'
               AND u.status = 'active'
             GROUP BY activity.activity_date
             ORDER BY activity.activity_date ASC`
        );
        const [[todayRow]] = await db.query(
            "SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today"
        );
        const activityByDate = new Map(
            activityRows.map((row) => [row.activity_date, Number(row.active_members)])
        );
        const [year, month, day] = todayRow.today.split('-').map(Number);
        const dailyActiveMembers = Array.from({ length: 7 }, (_, index) => {
            const date = new Date(Date.UTC(year, month - 1, day - 6 + index));
            const key = date.toISOString().slice(0, 10);
            return { date: key, active_members: activityByDate.get(key) || 0 };
        });
        const membersWithGoals = Number(goalSuccess.members_with_goals || 0);

        res.json({
            success: true,
            data: {
                total_members: Number(memberCounts.total_members || 0),
                active_members: Number(memberCounts.active_members || 0),
                suspended_members: Number(memberCounts.suspended_members || 0),
                blocked_members: Number(memberCounts.blocked_members || 0),
                daily_active_members: Number(activeToday.total || 0),
                active_savings_plans: Number(planCounts.total || 0),
                members_with_goals: membersWithGoals,
                members_with_completed_goal: Number(
                    goalSuccess.members_with_completed_goal || 0
                ),
                goal_success_rate: membersWithGoals > 0
                    ? Math.round(
                        Number(goalSuccess.members_with_completed_goal || 0) /
                        membersWithGoals * 100
                    )
                    : 0,
                pending_ai_reviews: Number(reviewCounts.pending || 0),
                flagged_ai_reviews: Number(reviewCounts.flagged || 0),
                daily_active_members_trend: dailyActiveMembers
            }
        });
    } catch (error) {
        console.error('Admin dashboard error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to load platform analytics'
        });
    }
};

exports.listMembers = async (req, res) => {
    try {
        if (
            (req.query.search !== undefined && typeof req.query.search !== 'string') ||
            (req.query.status !== undefined && typeof req.query.status !== 'string')
        ) {
            return res.status(400).json({
                success: false,
                message: 'Search and status filters must be single values'
            });
        }
        const search = typeof req.query.search === 'string'
            ? req.query.search.trim().slice(0, 100)
            : '';
        const status = typeof req.query.status === 'string' ? req.query.status : '';
        if (status && !ACCOUNT_STATUSES.has(status)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid account status filter'
            });
        }

        const page = Math.min(
            100000,
            Math.max(1, Number.parseInt(req.query.page, 10) || 1)
        );
        const pageSize = 25;
        const offset = (page - 1) * pageSize;
        const filters = ["role = 'user'"];
        const values = [];
        if (search) {
            filters.push('(name LIKE ? OR email LIKE ?)');
            values.push(`%${search}%`, `%${search}%`);
        }
        if (status) {
            filters.push('status = ?');
            values.push(status);
        }
        const whereClause = filters.join(' AND ');

        const [[count]] = await db.query(
            `SELECT COUNT(*) AS total FROM users WHERE ${whereClause}`,
            values
        );
        const [members] = await db.query(
            `SELECT id, name, email, status, status_reason, created_at
             FROM users
             WHERE ${whereClause}
             ORDER BY created_at DESC, id DESC
             LIMIT ? OFFSET ?`,
            [...values, pageSize, offset]
        );
        res.json({
            success: true,
            data: {
                members,
                total: Number(count.total),
                page,
                page_size: pageSize
            }
        });
    } catch (error) {
        console.error('Admin member list error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to load members'
        });
    }
};

exports.createMember = async (req, res) => {
    try {
        const member = normalizeMember(req.body);
        if (member.error) {
            return res.status(400).json({ success: false, message: member.error });
        }
        if (typeof req.body.password !== 'string' || req.body.password.length < 8) {
            return res.status(400).json({
                success: false,
                message: 'Temporary password must contain at least 8 characters'
            });
        }

        const [existing] = await db.query(
            'SELECT id FROM users WHERE email = ?',
            [member.email]
        );
        if (existing.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'Email is already registered'
            });
        }
        const passwordHash = await bcrypt.hash(req.body.password, 10);
        const [result] = await db.query(
            `INSERT INTO users
                (name, email, password, onboarding_completed, role, status, created_at, updated_at)
             VALUES (?, ?, ?, 0, 'user', 'active', NOW(), NOW())`,
            [member.name, member.email, passwordHash]
        );
        res.status(201).json({
            success: true,
            data: {
                id: result.insertId,
                name: member.name,
                email: member.email,
                status: 'active'
            }
        });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({
                success: false,
                message: 'Email is already registered'
            });
        }
        console.error('Admin member creation error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to create member'
        });
    }
};

exports.updateMember = async (req, res) => {
    const memberId = parseUserId(req.params.id);
    if (!memberId) {
        return res.status(400).json({ success: false, message: 'Invalid member ID' });
    }
    const member = normalizeMember(req.body);
    if (member.error) {
        return res.status(400).json({ success: false, message: member.error });
    }

    try {
        const [result] = await db.query(
            `UPDATE users
             SET name = ?, email = ?, updated_at = NOW()
             WHERE id = ? AND role = 'user'`,
            [member.name, member.email, memberId]
        );
        if (result.affectedRows === 0) {
            const [existing] = await db.query(
                "SELECT id FROM users WHERE id = ? AND role = 'user'",
                [memberId]
            );
            if (existing.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Member not found'
                });
            }
        }
        res.json({ success: true, message: 'Member updated successfully' });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({
                success: false,
                message: 'Email is already registered'
            });
        }
        console.error('Admin member update error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to update member'
        });
    }
};

exports.setMemberStatus = async (req, res) => {
    const memberId = parseUserId(req.params.id);
    if (!memberId) {
        return res.status(400).json({ success: false, message: 'Invalid member ID' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { status, reason } = body;
    if (!ACCOUNT_STATUSES.has(status)) {
        return res.status(400).json({ success: false, message: 'Invalid account status' });
    }
    const statusReason = typeof reason === 'string' ? reason.trim() : '';
    if (statusReason.length > 255) {
        return res.status(400).json({
            success: false,
            message: 'Status reason must contain at most 255 characters'
        });
    }

    try {
        const [result] = await db.query(
            `UPDATE users
             SET status = ?,
                 status_reason = ?,
                 status_changed_by = ?,
                 status_changed_at = NOW(),
                 updated_at = NOW()
             WHERE id = ? AND role = 'user'`,
            [
                status,
                status === 'active' ? null : (statusReason || null),
                req.user.id,
                memberId
            ]
        );
        if (result.affectedRows === 0) {
            const [existing] = await db.query(
                "SELECT id FROM users WHERE id = ? AND role = 'user'",
                [memberId]
            );
            if (existing.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Member not found or cannot be managed'
                });
            }
        }
        res.json({ success: true, message: `Member ${status} successfully` });
    } catch (error) {
        console.error('Admin member status update error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to update member status'
        });
    }
};

exports.blockMember = async (req, res) => {
    req.body = req.body && typeof req.body === 'object' ? req.body : {};
    req.body.status = 'blocked';
    return exports.setMemberStatus(req, res);
};

exports.listAiReviews = async (req, res) => {
    if (req.query.status !== undefined && typeof req.query.status !== 'string') {
        return res.status(400).json({
            success: false,
            message: 'AI review status must be a single value'
        });
    }
    const status = typeof req.query.status === 'string'
        ? req.query.status
        : 'pending';
    const validFilters = new Set(['pending', 'approved', 'flagged', 'all']);
    if (!validFilters.has(status)) {
        return res.status(400).json({
            success: false,
            message: 'Invalid AI review status filter'
        });
    }

    try {
        const whereClause = status === 'all'
            ? "WHERE ai_source = 'ai'"
            : 'WHERE ai_source = \'ai\' AND review_status = ?';
        const values = status === 'all' ? [] : [status];
        const [allocations] = await db.query(
            `SELECT id, allocation_year, allocation_month,
                    needs_percent, savings_percent, invest_percent,
                    raw_needs_percent, raw_savings_percent, raw_invest_percent,
                    raw_percentages_valid, allocation_reasoning,
                    review_status, review_note, reviewed_at
             FROM ai_monthly_allocations
             ${whereClause}
             ORDER BY FIELD(review_status, 'pending', 'flagged', 'approved'),
                      allocation_year DESC, allocation_month DESC, id DESC
             LIMIT 100`,
            values
        );
        res.json({ success: true, data: allocations });
    } catch (error) {
        console.error('Admin AI review list error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to load AI quality review queue'
        });
    }
};

exports.reviewAiAllocation = async (req, res) => {
    const allocationId = parseUserId(req.params.id);
    if (!allocationId) {
        return res.status(400).json({
            success: false,
            message: 'Invalid allocation ID'
        });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { status, note } = body;
    const reviewNote = typeof note === 'string' ? note.trim() : '';
    if (!REVIEW_STATUSES.has(status)) {
        return res.status(400).json({
            success: false,
            message: 'Review status must be approved or flagged'
        });
    }
    if (status === 'flagged' && !reviewNote) {
        return res.status(400).json({
            success: false,
            message: 'A reason is required when flagging an AI result'
        });
    }
    if (reviewNote.length > 500) {
        return res.status(400).json({
            success: false,
            message: 'Review note must contain at most 500 characters'
        });
    }

    try {
        const [result] = await db.query(
            `UPDATE ai_monthly_allocations
             SET review_status = ?, review_note = ?, reviewed_by = ?, reviewed_at = NOW()
            WHERE id = ? AND ai_source = 'ai'`,
            [status, reviewNote || null, req.user.id, allocationId]
        );
        if (result.affectedRows === 0) {
            const [existing] = await db.query(
               'SELECT id, ai_source FROM ai_monthly_allocations WHERE id = ?',
                [allocationId]
            );
            if (existing.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'AI allocation not found'
                });
            }
            if (existing[0].ai_source !== 'ai') {
                return res.status(400).json({
                    success: false,
                    message: 'This allocation is not an AI-generated result'
                });
            }
        }
        res.json({ success: true, message: 'AI quality review saved' });
    } catch (error) {
        console.error('Admin AI review update error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to save AI quality review'
        });
    }
};
