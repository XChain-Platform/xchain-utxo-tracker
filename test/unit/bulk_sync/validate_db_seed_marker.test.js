'use strict'

const assert = require('assert')

const { walkDatabases } = require('../../../src/bulk_sync/validate_db.js')
const { SEEDED_UNDO_MARKER_KEY } = require('../../../src/XChainUtxoTracker/constants.js')

function iterator(entries) {
    const sorted = entries.slice().sort((a, b) => Buffer.compare(a.key, b.key))
    let index = 0
    return { next: async () => sorted[index++] || null }
}

function entry(key, value) {
    return { key: Buffer.from(key), value: Buffer.from(value) }
}

describe('bulk-sync validate_db seed marker', function () {
    it('accepts only a candidate marker that names the candidate tip', async function () {
        const tip = Buffer.alloc(32, 0x31)
        const common = entry(Buffer.from('B-common'), Buffer.from('value'))
        const oldValue = Buffer.concat([tip, Buffer.alloc(8)])
        const result = await walkDatabases(
            iterator([common]),
            iterator([common, entry(SEEDED_UNDO_MARKER_KEY, oldValue)]),
            20,
            tip,
        )
        assert.strictEqual(result.expectedSeedMarkers, 1)
        assert.strictEqual(result.diffs.length, 0)
        assert.strictEqual(result.stats['4d'], undefined)
    })

    it('still reports other M keys and a corrupt seed marker as extra', async function () {
        const tip = Buffer.alloc(32, 0x31)
        const otherM = Buffer.concat([Buffer.from('M'), Buffer.alloc(31), Buffer.from([1])])
        const result = await walkDatabases(
            iterator([]),
            iterator([
                entry(SEEDED_UNDO_MARKER_KEY, Buffer.alloc(32, 0x32)),
                entry(otherM, tip),
            ]),
            20,
            tip,
        )
        assert.strictEqual(result.expectedSeedMarkers, 0)
        assert.strictEqual(result.stats['4d'].extra, 2)
        assert.deepStrictEqual(result.diffs.map(diff => diff.type), ['extra', 'extra'])
    })
})
