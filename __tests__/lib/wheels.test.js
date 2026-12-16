/**
 * Pure wheel logic: validation, winner picking, the legacy shape, and the
 * migration script's conversion (which must match what the app writes).
 */
jest.mock('@/lib/dynamodb', () => ({ docClient: { send: jest.fn() }, TableNames: { Wheels: 'WheelApp_Wheels', Access: 'WheelApp_Access' } }))

import { grantDiff } from '@/lib/access/grants'
import { detachTeamWheel, normalizeWheel, pickWinners, wheelSideItems, wheelView } from '@/lib/wheels/store'
import { normalizeCategoryUpdate, normalizeName, normalizeNewCategories, sanitizeCategories, sanitizeCategory, WheelError } from '@/lib/wheels/validate'
import { convertWheel, grantRows, isLegacyWheel } from '@/scripts/migrate-sharing.mjs'

let n = 0
const newId = () => `id-${++n}`
beforeEach(() => {
  n = 0
})

describe('validation', () => {
  it('trims names and rejects empty or long ones', () => {
    expect(normalizeName('  Lunch ')).toBe('Lunch')
    for (const bad of ['', '   ', 'x'.repeat(101), 5, null]) expect(() => normalizeName(bad)).toThrow(WheelError)
  })

  it('fills defaults for new categories and drops unknown fields', () => {
    expect(normalizeNewCategories([{ name: 'A', weight: 3, color: '#000', admin: true }, {}], newId)).toEqual([
      { id: 'id-1', name: 'A', weight: 3, color: '#000' },
      { id: 'id-2', name: 'Category 2', weight: 10, color: '#ffffff' },
    ])
  })

  it('rejects duplicate category ids and preserves stored memberId while ignoring client memberId', () => {
    const existing = [
      { id: 'c1', name: 'Alice', weight: 10, color: '#fff', memberId: 'u-alice' },
      { id: 'c2', name: 'Bob', weight: 10, color: '#fff' },
    ]
    expect(normalizeCategoryUpdate([
      { id: 'c1', name: 'Alice B', weight: 5, memberId: 'u-spoof' },
      { id: '', name: 'New', weight: 10, memberId: 'u-victim' },
    ], newId, existing)).toEqual([
      { id: 'c1', name: 'Alice B', weight: 5, color: '#ffffff', memberId: 'u-alice' },
      { id: 'id-1', name: 'New', weight: 10, color: '#ffffff' },
    ])
    expect(() => normalizeCategoryUpdate([{ id: 'c1', name: 'A' }, { id: 'c1', name: 'B' }], newId, existing)).toThrow(/Duplicate/)
  })

  it('sanitises categories with an allowlist and detaches team wheels idempotently', () => {
    const cat = { id: 'c1', name: 'Alice', weight: 10, color: '#111', selectedCount: 2, memberId: 'u-alice', secret: 'nope' }
    expect(sanitizeCategory(cat)).toEqual({ id: 'c1', name: 'Alice', weight: 10, color: '#111', selectedCount: 2 })
    expect(sanitizeCategory(cat, { includeMemberId: true })).toEqual({ id: 'c1', name: 'Alice', weight: 10, color: '#111', selectedCount: 2, memberId: 'u-alice' })
    expect(sanitizeCategories(null)).toEqual([])

    const plain = { wheelId: 'w1', categories: [{ id: 'c1', name: 'A', weight: 10 }] }
    expect(detachTeamWheel(null)).toBeNull()
    expect(detachTeamWheel(plain)).toBe(plain)
    expect(wheelSideItems(null, null)).toEqual([])
  })

  it.each([
    ['not an array', 'x'],
    ['51 items', Array.from({ length: 51 }, () => ({}))],
    ['a null item', [null]],
    ['an array item', [[]]],
    ['a long name', [{ name: 'x'.repeat(51) }]],
    ['zero weight', [{ weight: 0 }]],
    ['huge weight', [{ weight: 10001 }]],
    ['NaN weight', [{ weight: NaN }]],
    ['a long color', [{ color: 'x'.repeat(31) }]],
  ])('rejects new categories with %s', (_, value) => {
    expect(() => normalizeNewCategories(value, newId)).toThrow(WheelError)
  })

  it('keeps ids and valid spin counts on update, and replaces bad ones', () => {
    expect(normalizeCategoryUpdate([{ id: 'c1', name: 'A', weight: 2, selectedCount: 3 }, { id: 'x'.repeat(65), selectedCount: -1 }], newId)).toEqual([
      { id: 'c1', name: 'A', weight: 2, color: '#ffffff', selectedCount: 3 },
      { id: 'id-1', name: 'Category 2', weight: 10, color: '#ffffff' },
    ])
  })

  it('rejects duplicate category ids and preserves stored memberId while ignoring client memberId', () => {
    const existing = [
      { id: 'c1', name: 'Alice', weight: 10, color: '#fff', memberId: 'u-alice' },
      { id: 'c2', name: 'Bob', weight: 10, color: '#fff' },
    ]
    expect(normalizeCategoryUpdate([
      { id: 'c1', name: 'Alice B', weight: 5, memberId: 'u-spoof' },
      { id: '', name: 'New', weight: 10, memberId: 'u-victim' },
    ], newId, existing)).toEqual([
      { id: 'c1', name: 'Alice B', weight: 5, color: '#ffffff', memberId: 'u-alice' },
      { id: 'id-1', name: 'New', weight: 10, color: '#ffffff' },
    ])
    expect(() => normalizeCategoryUpdate([{ id: 'c1', name: 'A' }, { id: 'c1', name: 'B' }], newId, existing)).toThrow(/Duplicate/)
  })

  it('sanitises categories with an allowlist and detaches team wheels idempotently', () => {
    const cat = { id: 'c1', name: 'Alice', weight: 10, color: '#111', selectedCount: 2, memberId: 'u-alice', secret: 'nope' }
    expect(sanitizeCategory(cat)).toEqual({ id: 'c1', name: 'Alice', weight: 10, color: '#111', selectedCount: 2 })
    expect(sanitizeCategory(cat, { includeMemberId: true })).toEqual({ id: 'c1', name: 'Alice', weight: 10, color: '#111', selectedCount: 2, memberId: 'u-alice' })
    expect(sanitizeCategories(null)).toEqual([])

    const plain = { wheelId: 'w1', categories: [{ id: 'c1', name: 'A', weight: 10 }] }
    expect(detachTeamWheel(null)).toBeNull()
    expect(detachTeamWheel(plain)).toBe(plain)
    expect(wheelSideItems(null, null)).toEqual([])
  })

  it.each([
    ['not an array', {}, /Invalid data/],
    ['51 items', Array.from({ length: 51 }, () => ({})), /cannot exceed 50/],
    ['a non-object', ['x'], /Invalid data/],
    ['a long name', [{ name: 'x'.repeat(51) }], /exceeds 50/],
    ['a bad weight', [{ weight: -1 }], /positive number/],
    ['a bad color', [{ color: 7 }], /color/],
  ])('rejects updates with %s', (_, value, message) => {
    expect(() => normalizeCategoryUpdate(value, newId)).toThrow(message)
  })
})

describe('pickWinners', () => {
  const cats = [{ id: 'a', weight: 10 }, { id: 'b', weight: 10 }, { id: 'c', weight: 10 }]

  it('picks by weight with the given random source and conserves the total', () => {
    const { winners, categories } = pickWinners(cats, 1, () => 0.5)
    expect(winners.map((w) => w.id)).toEqual(['b'])
    expect(categories.map((c) => c.weight)).toEqual([10 + 10 / 3 / 2, 10 - 10 / 3, 10 + 10 / 3 / 2])
    expect(categories[1].selectedCount).toBe(1)
    expect(categories.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(30, 10)
  })

  it('falls back to the last category if rounding leaves the draw past the end', () => {
    expect(pickWinners(cats, 1, () => 1).winners[0].id).toBe('c')
  })

  it('does not change its input', () => {
    pickWinners(cats, 5)
    expect(cats).toEqual([{ id: 'a', weight: 10 }, { id: 'b', weight: 10 }, { id: 'c', weight: 10 }])
  })
})

describe('legacy wheels', () => {
  const legacy = { PK: 'WHEEL#w', wheelId: 'w', name: 'Old', ownerId: 'o', collaborators: ['a', 'b', 'o', 5], viewers: ['b', 'c'], categories: [] }

  it('reads arrays as an access map: edit wins, the owner and junk are skipped', () => {
    const w = normalizeWheel(legacy)
    expect(w.access).toEqual({ a: 'edit', b: 'edit', c: 'view' })
    expect(w).toMatchObject({ orgId: null, teamAccess: {}, orgAccess: null, grantOrgId: null })
    expect(w.collaborators).toBeUndefined()
    expect(w.version).toBeUndefined()
  })

  it('leaves current wheels and missing items alone', () => {
    const current = { wheelId: 'w', ownerId: 'o', access: { a: 'view' }, version: 3 }
    expect(normalizeWheel(current)).toBe(current)
    expect(normalizeWheel(null)).toBeNull()
  })

  it('still gives the page its collaborator and viewer lists', () => {
    expect(wheelView(normalizeWheel(legacy), 'owner')).toMatchObject({ role: 'owner', collaborators: ['a', 'b'], viewers: ['c'] })
  })

  it('converts in the migration script exactly as the app reads it, with the same index rows', () => {
    const now = '2026-11-21T00:00:00.000Z'
    const converted = convertWheel(legacy, now)
    const { version, updatedAt, ...shape } = converted
    expect(shape).toEqual(normalizeWheel(legacy))
    expect({ version, updatedAt }).toEqual({ version: 1, updatedAt: now })

    const appRows = grantDiff('wheel', 'w', null, converted).map((op) => ({ ...op.Put.Item, updatedAt: now }))
    expect(grantRows(converted, now)).toEqual(appRows)
  })

  it('only selects wheels without a version', () => {
    expect(isLegacyWheel(legacy)).toBe(true)
    expect(isLegacyWheel({ ...legacy, version: 1 })).toBe(false)
    expect(isLegacyWheel({ PK: 'COIN#x' })).toBe(false)
  })
})
