function is_object_id_like(value: any): boolean {
    return value !== null && typeof value === 'object' && (value._bsontype === 'ObjectId' || value._bsontype === 'ObjectID');
}

/**
 * Makes history records byte-diffable: strips the history `_id`, masks every
 * ObjectId with a first-seen `<oid:N>` placeholder (same value → same
 * placeholder, so cross-field identity stays visible), masks every Date with
 * `<date>` (record `created_at` plus the timestamps deletes keep in `changes`),
 * recursively sorts object keys and orders records by
 * (action, method, document_id, changes).
 */
export function normalize_records(records: any[]): any[] {
    const oid_placeholders = new Map<string, string>();

    const mask_oid = (hex: string): string => {
        let placeholder = oid_placeholders.get(hex);
        if (!placeholder) {
            placeholder = `<oid:${oid_placeholders.size + 1}>`;
            oid_placeholders.set(hex, placeholder);
        }
        return placeholder;
    };

    const walk = (value: any): any => {
        if (value instanceof Date) {
            return '<date>';
        }
        if (is_object_id_like(value)) {
            return mask_oid(String(value));
        }
        if (Array.isArray(value)) {
            return value.map(walk);
        }
        if (value !== null && typeof value === 'object') {
            const out: Record<string, any> = {};
            for (const key of Object.keys(value).sort()) {
                out[key] = walk(value[key]);
            }
            return out;
        }
        return value;
    };

    const sort_key = (record: any): string =>
        [record.action, record.method, record.document_id ?? '', JSON.stringify(record.changes)].join('|');

    return records
        .map(({ _id, ...rest }: any) => rest)
        .map(record => walk(record))
        .sort((a, b) => {
            const key_a = sort_key(a);
            const key_b = sort_key(b);
            return key_a < key_b ? -1 : key_a > key_b ? 1 : 0;
        });
}
