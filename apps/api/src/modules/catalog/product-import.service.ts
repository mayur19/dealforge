import {
  currencyMinorDigits,
  type ProductImportConflict,
  type ProductImportIssue,
  type ProductImportResult,
  type ProductImportRow,
  type SessionUser,
} from '@dealforge/shared';
import { withTransaction, type Db } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import { recordAudit } from '../audit/audit.service.js';
import { parseProductCsv, type ImportInputRow } from './product-import.csv.js';
import { createProductRepository, type ProductRepository } from './products.repository.js';

function resultRow(
  { row, product, descriptionProvided }: ImportInputRow,
  action: ProductImportRow['action'],
): ProductImportRow {
  const { sku, name, category, type, unit, listPriceMinor, unitCostMinor, description } = product;
  return {
    row,
    sku,
    name,
    category,
    type,
    unit,
    listPriceMinor,
    unitCostMinor,
    action,
    ...(descriptionProvided ? { description } : {}),
  };
}

function counts(rows: readonly ProductImportRow[]) {
  return {
    created: rows.filter(({ action }) => action === 'CREATE').length,
    updated: rows.filter(({ action }) => action === 'UPDATE').length,
    skipped: rows.filter(({ action }) => action === 'SKIP').length,
  };
}

async function previewImport(
  repo: ProductRepository,
  actor: SessionUser,
  rows: readonly ImportInputRow[],
  issues: readonly ProductImportIssue[],
  policy: ProductImportConflict,
): Promise<ProductImportResult> {
  const existing = new Set(
    await repo.findExistingSkus(
      actor.organizationId,
      rows.map(({ product }) => product.sku),
    ),
  );
  const results = rows.map((input) =>
    resultRow(input, existing.has(input.product.sku) ? policy : 'CREATE'),
  );
  return { dryRun: true, ...counts(results), rows: results, errors: issues };
}

async function saveRow(
  repo: ProductRepository,
  actor: SessionUser,
  input: ImportInputRow,
  policy: ProductImportConflict,
): Promise<ProductImportRow['action']> {
  const { product, descriptionProvided } = input;
  if (await repo.insertIfNew(actor.organizationId, actor.id, product)) return 'CREATE';
  if (policy === 'SKIP') return 'SKIP';
  if (!(await repo.updateImportedProduct(actor.organizationId, product, descriptionProvided))) {
    throw errors.conflict('Catalog changed during import. Preview the file again.');
  }
  return 'UPDATE';
}

async function commitImport(
  db: Db,
  actor: SessionUser,
  rows: readonly ImportInputRow[],
  policy: ProductImportConflict,
  requestId: string,
): Promise<ProductImportResult> {
  return withTransaction(db, async (tx) => {
    const repo = createProductRepository(tx);
    const actions = new Map<string, ProductImportRow['action']>();
    // Use the same lock order for overlapping imports, independent of CSV order.
    const ordered = [...rows].sort((a, b) => a.product.sku.localeCompare(b.product.sku));
    for (const input of ordered) {
      actions.set(input.product.sku, await saveRow(repo, actor, input, policy));
    }
    const results = rows.map((input) => resultRow(input, actions.get(input.product.sku)!));
    const totals = counts(results);
    await recordAudit(tx, {
      organizationId: actor.organizationId,
      actorUserId: actor.id,
      action: 'product.imported',
      entityType: 'product_import',
      metadata: { ...totals, onConflict: policy },
      requestId,
    });
    return { dryRun: false, ...totals, rows: results, errors: [] };
  });
}

export function createProductImportService(db: Db) {
  const repo = createProductRepository(db);
  return async (
    actor: SessionUser,
    csv: string,
    dryRun: boolean,
    policy: ProductImportConflict,
    requestId: string,
  ): Promise<ProductImportResult> => {
    const { rows, errors: issues } = parseProductCsv(csv, currencyMinorDigits(actor.currencyCode));
    if (dryRun) return previewImport(repo, actor, rows, issues, policy);
    if (issues.length > 0) throw errors.validation(issues);
    return commitImport(db, actor, rows, policy, requestId);
  };
}

export type ProductImportService = ReturnType<typeof createProductImportService>;
