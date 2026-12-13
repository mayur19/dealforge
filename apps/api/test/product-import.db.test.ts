import { MAX_PRODUCT_IMPORT_ROWS } from '@dealforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Db } from '../src/db/pool.js';
import { DEMO_PASSWORD } from '../src/db/seed.js';
import { freshDatabase, TEST_DATABASE_URL } from './db-setup.js';
import { silentLogger, testEnv, TEST_ORIGIN } from './helpers.js';

const HEADER = 'sku,name,category,type,unit,listPrice,unitCost,description';
const importCsv = (rows: string) => `${HEADER}\n${rows}`;
const existing = 'SKU-OLD,"Existing, renewed",Test,ONE_TIME,each,"1,234.50",0.31,Updated';
const incoming = 'SKU-NEW,Café,Test,RECURRING,seat,0.10,0.00,"An ""example"""';
const prior = {
  sku: 'SKU-OLD',
  name: 'Existing',
  category: 'Test',
  type: 'ONE_TIME',
  unit: 'each',
  listPriceMinor: 600,
  unitCostMinor: 100,
};
type Session = { agent: ReturnType<typeof request.agent>; csrf: string };

describe.skipIf(!TEST_DATABASE_URL)('product CSV import (DF-015)', () => {
  let db: Db;
  let pricing: Session;
  let corvid: Session;
  let rep: Session;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    db = await freshDatabase();
    app = createApp({ env: testEnv(), logger: silentLogger, db, version: 'test' });
    const login = async (email: string): Promise<Session> => {
      const agent = request.agent(app);
      const response = await agent
        .post('/api/v1/auth/login')
        .set('Origin', TEST_ORIGIN)
        .send({ email, password: DEMO_PASSWORD });
      expect(response.status).toBe(200);
      return { agent, csrf: response.body.data.csrfToken as string };
    };
    pricing = await login('pricing@helix.example');
    corvid = await login('admin@corvid.example');
    rep = await login('rep@helix.example');
    for (const [session, listPriceMinor] of [
      [pricing, 600],
      [corvid, 9800],
    ] as const) {
      const response = await session.agent
        .post('/api/v1/products')
        .set('Origin', TEST_ORIGIN)
        .set('X-CSRF-Token', session.csrf)
        .send({ ...prior, listPriceMinor });
      expect(response.status).toBe(201);
    }
  });

  afterAll(async () => {
    await db?.end();
  });

  const submit = (session: Session, csv: string, dryRun = '', onConflict?: string) =>
    session.agent
      .post(`/api/v1/products/import${dryRun}`)
      .set('Origin', TEST_ORIGIN)
      .set('X-CSRF-Token', session.csrf)
      .send({ csv, onConflict });

  const catalogue = async () =>
    (
      await db.query(`
    SELECT o.slug, p.id, p.sku, p.name, p.list_price_minor::int AS price,
           p.unit_cost_minor::int AS cost, p.description, p.active
      FROM products p JOIN organizations o ON o.id=p.organization_id
     WHERE p.sku IN ('SKU-OLD', 'SKU-NEW', 'SKU-BAD', 'SKU-BAD-GROUP', 'SKU-NUL', 'SKU-ROLLBACK')
     ORDER BY o.slug, p.sku
  `)
    ).rows;

  const audit = async () =>
    (
      await db.query(`
    SELECT o.slug, e.metadata, e.request_id FROM audit_events e JOIN organizations o ON o.id=e.organization_id
     WHERE e.action='product.imported' ORDER BY e.id
  `)
    ).rows;

  it('previews partial errors with no database writes and rejects the entire invalid commit', async () => {
    const before = await catalogue();
    const csv = importCsv(`${existing}\n${incoming}\nSKU-BAD,Bad,Test,ONE_TIME,each,1.001,-1,`);
    const response = await submit(pricing, csv);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      dryRun: true,
      created: 1,
      skipped: 1,
      updated: 0,
      rows: [
        { row: 2, sku: 'SKU-OLD', listPriceMinor: 123450, action: 'SKIP' },
        { row: 3, sku: 'SKU-NEW', unitCostMinor: 0, action: 'CREATE' },
      ],
      errors: [
        { row: 4, path: 'listPrice' },
        { row: 4, path: 'unitCost' },
      ],
    });
    const invalid = await submit(pricing, csv, '?dryRun=false', 'UPDATE');
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.details).toEqual(response.body.data.errors);
    expect(await catalogue()).toEqual(before);
    expect(await audit()).toEqual([]);
  });

  it('rejects malformed price grouping and NUL text before committing any rows', async () => {
    const before = await catalogue();
    const priorAudit = await audit();
    const csv = importCsv(
      [
        existing,
        'SKU-BAD-GROUP,Bad,Test,ONE_TIME,each,"12,34","1,234.5,0",',
        'SKU-NUL,Null,Test,ONE_TIME,each,1,0,"Null\u0000description"',
      ].join('\n'),
    );
    const preview = await submit(pricing, csv, '?dryRun=true', 'UPDATE');
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      updated: 1,
      rows: [{ row: 2, sku: 'SKU-OLD', listPriceMinor: 123450, action: 'UPDATE' }],
      errors: [
        { row: 3, path: 'listPrice', message: expect.stringContaining('three-digit') },
        { row: 3, path: 'unitCost', message: expect.stringContaining('three-digit') },
        { row: 4, path: 'description', message: expect.stringContaining('NUL') },
      ],
    });

    const invalid = await submit(pricing, csv, '?dryRun=false', 'UPDATE');
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.details).toEqual(preview.body.data.errors);
    expect(await catalogue()).toEqual(before);
    expect(await audit()).toEqual(priorAudit);
  });

  it('applies SKIP and UPDATE to the local tenant, producing one audit event per commit', async () => {
    const csv = importCsv(`${existing}\n${incoming}`);
    const before = await catalogue();
    const tenantA = before.find((row) => row.slug === 'helix-managed-services');
    const tenantB = before.find((row) => row.slug === 'corvid-industrial-supply');
    const preview = await submit(pricing, csv, '?dryRun=true', 'UPDATE');
    expect(preview.body.data).toMatchObject({ dryRun: true, created: 1, updated: 1, skipped: 0 });
    expect(await catalogue()).toEqual(before);
    const skipped = await submit(pricing, csv, '?dryRun=false', 'SKIP');
    expect(skipped.status).toBe(200);
    expect(skipped.body.data).toMatchObject({ dryRun: false, created: 1, skipped: 1, updated: 0 });
    expect(await catalogue()).toEqual(
      expect.arrayContaining([
        tenantA,
        tenantB,
        expect.objectContaining({
          sku: 'SKU-NEW',
          price: 10,
          cost: 0,
          name: 'Café',
          description: 'An "example"',
        }),
      ]),
    );
    const updated = await submit(pricing, importCsv(existing), '?dryRun=false', 'UPDATE');
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ created: 0, skipped: 0, updated: 1 });
    expect(await catalogue()).toEqual(
      expect.arrayContaining([
        tenantB,
        expect.objectContaining({
          slug: 'helix-managed-services',
          id: tenantA!.id,
          sku: 'SKU-OLD',
          price: 123450,
          cost: 31,
          name: 'Existing, renewed',
        }),
      ]),
    );
    expect(await audit()).toMatchObject([
      {
        slug: 'helix-managed-services',
        metadata: { created: 1, skipped: 1, updated: 0, onConflict: 'SKIP' },
      },
      {
        slug: 'helix-managed-services',
        metadata: { created: 0, skipped: 0, updated: 1, onConflict: 'UPDATE' },
      },
    ]);
  });

  it('rolls back an update and a new SKU when the audit insert fails', async () => {
    const before = await catalogue();
    const priorAudit = await audit();
    await db.query(
      "ALTER TABLE audit_events ADD CONSTRAINT test_import_audit_rejection CHECK (action <> 'product.imported') NOT VALID",
    );
    try {
      const csv = importCsv(
        'SKU-OLD,Would change,Test,ONE_TIME,each,1.23,0.01,\nSKU-ROLLBACK,Would insert,Test,ONE_TIME,each,2,0,',
      );
      expect((await submit(pricing, csv, '?dryRun=false', 'UPDATE')).status).toBe(500);
      expect(await catalogue()).toEqual(before);
      expect(await audit()).toEqual(priorAudit);
    } finally {
      await db.query('ALTER TABLE audit_events DROP CONSTRAINT test_import_audit_rejection');
    }
  });

  it('validates authorization and requires an explicit conflict policy before committing', async () => {
    expect(
      (
        await request(app)
          .post('/api/v1/products/import')
          .send({ csv: importCsv(existing) })
      ).status,
    ).toBe(401);
    expect((await submit(rep, importCsv(existing))).status).toBe(403);
    const noCsrf = await pricing.agent
      .post('/api/v1/products/import')
      .set('Origin', TEST_ORIGIN)
      .send({ csv: importCsv(existing) });
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
    expect((await submit(pricing, importCsv(existing), '?dryRun=false')).status).toBe(422);
    expect((await submit(pricing, importCsv(existing), '?dryRun=0')).status).toBe(422);
    expect((await submit(pricing, importCsv(existing), '?dryRun=true', 'upsert')).status).toBe(422);
  });

  it('reports duplicate normalized SKUs, wrong column counts, and malformed quoted records', async () => {
    const csv = importCsv(`${incoming}\n sku-new,Duplicate,Test,ONE_TIME,each,1,0,\nSHORT,Short`);
    const preview = await submit(pricing, csv);
    expect(preview.status).toBe(200);
    expect(preview.body.data.errors).toMatchObject([
      { row: 3, path: 'sku' },
      { row: 4, path: 'csv' },
    ]);
    const quoted = await submit(pricing, importCsv('BROKEN,"unclosed'));
    expect(quoted.body.data.errors).toMatchObject([{ row: 2, path: 'csv' }]);
    const header = await submit(pricing, 'sku,name\nBAD,Bad');
    expect(header.body.data.errors).toMatchObject([{ row: 1, path: 'csv' }]);
  });

  it('uses the session tenant currency and retains an archived product and omitted description', async () => {
    await db.query(
      `UPDATE organizations SET currency_code='JPY' WHERE slug='corvid-industrial-supply'`,
    );
    await db.query(
      `UPDATE products SET active=false, description='Archived notes' WHERE sku='SKU-OLD' AND organization_id=(SELECT id FROM organizations WHERE slug='corvid-industrial-supply')`,
    );
    const csv =
      'sku,name,category,type,unit,listPrice,unitCost\nSKU-OLD,Updated,Test,ONE_TIME,each,1234,8';
    const invalid = await submit(corvid, csv.replace(',1234,8', ',12.34,8'));
    expect(invalid.body.data.errors).toMatchObject([{ row: 2, path: 'listPrice' }]);
    const before = await catalogue();
    const response = await submit(corvid, csv, '?dryRun=false', 'UPDATE');
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      updated: 1,
      rows: [{ sku: 'SKU-OLD', listPriceMinor: 1234, unitCostMinor: 8 }],
    });
    const after = await catalogue();
    expect(after.find((row) => row.slug === 'corvid-industrial-supply')).toMatchObject({
      price: 1234,
      cost: 8,
      active: false,
      description: 'Archived notes',
    });
    expect(after.filter((row) => row.slug === 'helix-managed-services')).toEqual(
      before.filter((row) => row.slug === 'helix-managed-services'),
    );
  });

  it('reports physical lines for BOM-prefixed CSV with blanks and quoted newlines and enforces the row limit', async () => {
    const csv = `\uFEFF${HEADER}\r\n\r\nSKU-MULTI,"First\r\nSecond",Test,ONE_TIME,each,12.34,1,Line break\r\nSHORT,Only`;
    const response = await submit(pricing, csv);
    expect(response.status).toBe(200);
    expect(response.body.data.rows).toMatchObject([
      {
        row: 4,
        sku: 'SKU-MULTI',
        name: 'First\nSecond',
        category: 'Test',
        type: 'ONE_TIME',
        unit: 'each',
        description: 'Line break',
      },
    ]);
    expect(response.body.data.errors).toMatchObject([{ row: 5, path: 'csv' }]);
    const headerOnly = await submit(pricing, HEADER);
    expect(headerOnly.body.data.errors).toMatchObject([
      { row: 1, message: 'Expected at least one product' },
    ]);
    const tooMany = await submit(
      pricing,
      importCsv(
        Array.from(
          { length: MAX_PRODUCT_IMPORT_ROWS + 1 },
          (_, index) => `ITEM-${index},A,Test,ONE_TIME,each,1,0,`,
        )
          .concat('UNREAD,"unclosed')
          .join('\n'),
      ),
    );
    expect(tooMany.body.data.errors).toMatchObject([
      {
        row: MAX_PRODUCT_IMPORT_ROWS + 2,
        path: 'csv',
        message: `CSV must contain at most ${MAX_PRODUCT_IMPORT_ROWS} products`,
      },
    ]);
    expect(tooMany.body.data.rows).toEqual([]);
  });
});
