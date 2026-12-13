import { z } from 'zod';
import type { CreateProductRequest } from './products.js';

export const PRODUCT_IMPORT_COLUMNS = [
  'sku',
  'name',
  'category',
  'type',
  'unit',
  'listPrice',
  'unitCost',
] as const;
export const MAX_PRODUCT_IMPORT_ROWS = 5_000;
export const MAX_PRODUCT_CSV_LENGTH = 500_000;
export const productImportConflictSchema = z.enum(['SKIP', 'UPDATE']);
export type ProductImportConflict = z.infer<typeof productImportConflictSchema>;

export const productImportQuerySchema = z
  .object({
    dryRun: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
  })
  .strict();

export const productImportBodySchema = z
  .object({
    csv: z.string().min(1).max(MAX_PRODUCT_CSV_LENGTH),
    onConflict: productImportConflictSchema.optional(),
  })
  .strict();

export const productImportIssueSchema = z.object({
  row: z.number().int().positive(),
  path: z.string(),
  message: z.string(),
});
export type ProductImportIssue = z.infer<typeof productImportIssueSchema>;

export interface ProductImportRow extends Pick<
  CreateProductRequest,
  'sku' | 'name' | 'category' | 'type' | 'unit' | 'listPriceMinor' | 'unitCostMinor'
> {
  readonly row: number;
  readonly description?: string;
  readonly action: 'CREATE' | ProductImportConflict;
}

export interface ProductImportResult {
  readonly dryRun: boolean;
  readonly created: number;
  readonly updated: number;
  readonly skipped: number;
  readonly rows: readonly ProductImportRow[];
  readonly errors: readonly ProductImportIssue[];
}
