const test = require('node:test');
const assert = require('node:assert/strict');

const {
    extractAiAllocationQuality
} = require('../src/services/aiReviewService');

test('captures valid raw allocation percentages for admin quality review', () => {
    assert.deepEqual(
        extractAiAllocationQuality(JSON.stringify({
            allocation_suggestion: {
                needs_percent: 50,
                savings_percent: 30,
                invest_percent: 20
            },
            allocation_reasoning: 'Prioritizes essentials and active savings goals.'
        })),
        {
            rawNeedsPercent: 50,
            rawSavingsPercent: 30,
            rawInvestPercent: 20,
            allocationReasoning: 'Prioritizes essentials and active savings goals.',
            rawPercentagesValid: true
        }
    );
});

test('preserves numeric output while flagging invalid percentage totals', () => {
    const result = extractAiAllocationQuality({
        allocation_suggestion: {
            needs_percent: 55,
            savings_percent: 30,
            invest_percent: 20
        }
    });

    assert.equal(result.rawNeedsPercent, 55);
    assert.equal(result.rawSavingsPercent, 30);
    assert.equal(result.rawInvestPercent, 20);
    assert.equal(result.allocationReasoning, null);
    assert.equal(result.rawPercentagesValid, false);
});

test('marks missing or non-numeric AI percentages invalid without storing response text', () => {
    assert.deepEqual(extractAiAllocationQuality('not json'), {
        rawNeedsPercent: null,
        rawSavingsPercent: null,
        rawInvestPercent: null,
        allocationReasoning: null,
        rawPercentagesValid: false
    });
    assert.deepEqual(extractAiAllocationQuality(null), {
        rawNeedsPercent: null,
        rawSavingsPercent: null,
        rawInvestPercent: null,
        allocationReasoning: null,
        rawPercentagesValid: false
    });
    assert.deepEqual(extractAiAllocationQuality('null'), {
        rawNeedsPercent: null,
        rawSavingsPercent: null,
        rawInvestPercent: null,
        allocationReasoning: null,
        rawPercentagesValid: false
    });
});
