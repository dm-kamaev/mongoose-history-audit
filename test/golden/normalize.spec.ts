import { Types } from 'mongoose';
import { normalize_records } from './normalize';

describe('normalize_records', () => {
    it('strips history _id, masks Dates and ObjectIds with stable first-seen placeholders', () => {
        const doc_a = new Types.ObjectId('64f0a1c2cf6d2db7f599b212');
        const doc_b = new Types.ObjectId('64f0a1c2cf6d2db7f599b213');
        const records = [
            {
                _id: new Types.ObjectId('64f0a1c2cf6d2db7f599b001'),
                action: 'created',
                method: 'save',
                document_id: doc_a,
                modified_by: null,
                created_at: new Date(0),
                changes: { name: { old: null, new: 'x' } },
            },
            {
                _id: new Types.ObjectId('64f0a1c2cf6d2db7f599b002'),
                action: 'created',
                method: 'save',
                document_id: doc_b,
                modified_by: doc_a, // same id as doc a → same placeholder
                created_at: new Date(1),
                changes: { name: { old: null, new: 'y' } },
            },
        ];

        const normalized = normalize_records(records);
        expect(normalized).toHaveLength(2);
        for (const record of normalized) {
            expect(record).not.toHaveProperty('_id');
            expect(record.document_id).toMatch(/^<oid:\d+>$/);
            expect(record.created_at).toBe('<date>');
        }

        // walk order = input order, so doc a is <oid:1>; record sort puts 'x' first
        const [first, second] = normalized;
        expect(first.document_id).toBe('<oid:1>');
        expect(second.document_id).toBe('<oid:2>');
        expect(second.modified_by).toBe('<oid:1>');
    });

    it('sorts object keys recursively for stable diffs', () => {
        const [record] = normalize_records([
            { _id: null, b: 1, a: { d: 2, c: 3 }, action: 'created', method: 'save', document_id: null, changes: {} },
        ]);

        expect(Object.keys(record)).toEqual(['a', 'action', 'b', 'changes', 'document_id', 'method']);
        expect(Object.keys(record.a)).toEqual(['c', 'd']);
    });

    it('orders records by action, method, document_id and changes', () => {
        const records = [
            { _id: null, action: 'updated', method: 'save', document_id: null, changes: { p: 1 } },
            { _id: null, action: 'created', method: 'save', document_id: null, changes: { p: 1 } },
        ];

        expect(normalize_records(records).map(record => record.action)).toEqual(['created', 'updated']);
    });
});
