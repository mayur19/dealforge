import {
  createProductSchema,
  MAX_PRODUCT_IMPORT_ROWS,
  parseDecimalToMinor,
  PRODUCT_IMPORT_COLUMNS,
  type CreateProductRequest,
  type ProductImportIssue,
} from '@dealforge/shared';
import { CsvError, parse } from 'csv-parse/sync';

interface CsvRecord {
  readonly record: readonly string[];
  readonly info: { readonly lines: number };
}

export interface ImportInputRow {
  readonly row: number;
  readonly product: CreateProductRequest;
  readonly descriptionProvided: boolean;
}

interface ParsedImport {
  readonly rows: readonly ImportInputRow[];
  readonly errors: readonly ProductImportIssue[];
}

const allowedHeaders = new Set<string>([...PRODUCT_IMPORT_COLUMNS, 'description']);
const groupedDecimal = /^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const moneyPaths: Readonly<Record<string, string>> = {
  listPriceMinor: 'listPrice',
  unitCostMinor: 'unitCost',
};

function invalidFile(row: number, message: string): ParsedImport {
  return { rows: [], errors: [{ row, path: 'csv', message }] };
}

function moneyValue(
  value: string,
  path: string,
  digits: number,
  row: number,
  errors: ProductImportIssue[],
): number {
  try {
    if (value.includes(',') && !groupedDecimal.test(value.trim())) {
      throw new Error('Use commas only between three-digit groups in the whole amount');
    }
    return parseDecimalToMinor(value, digits);
  } catch (error) {
    errors.push({
      row,
      path,
      message: error instanceof Error ? error.message : 'Invalid decimal amount',
    });
    return 0;
  }
}

function parseRow(
  record: CsvRecord,
  headers: readonly string[],
  digits: number,
  errors: ProductImportIssue[],
): ImportInputRow | null {
  const row = record.info.lines;
  if (record.record.length !== headers.length) {
    errors.push({
      row,
      path: 'csv',
      message: `Expected ${headers.length} columns, received ${record.record.length}`,
    });
    return null;
  }
  const invalidText = record.record.findIndex((value) => value.includes('\0'));
  if (invalidText !== -1) {
    errors.push({ row, path: headers[invalidText]!, message: 'NUL characters are not allowed' });
    return null;
  }
  const values = Object.fromEntries(
    headers.map((header, index) => [header, record.record[index]!]),
  );
  const { listPrice, unitCost, ...productFields } = values;
  const errorCount = errors.length;
  const parsed = createProductSchema.safeParse({
    ...productFields,
    listPriceMinor: moneyValue(listPrice!, 'listPrice', digits, row, errors),
    unitCostMinor: moneyValue(unitCost!, 'unitCost', digits, row, errors),
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.join('.');
      errors.push({ row, path: moneyPaths[path] ?? path, message: issue.message });
    }
    return null;
  }
  return errors.length === errorCount
    ? { row, product: parsed.data, descriptionProvided: values.description !== undefined }
    : null;
}

export function parseProductCsv(csv: string, digits: number): ParsedImport {
  let records: CsvRecord[];
  try {
    // The sync overload omits the record envelope returned by info: true.
    records = parse(csv.replace(/\r\n?/g, '\n'), {
      bom: true,
      info: true,
      relax_column_count: true,
      skip_empty_lines: true,
      // Retain only the header, the allowed product rows, and the first overflowing row.
      to: MAX_PRODUCT_IMPORT_ROWS + 2,
      trim: true,
    }) as unknown as CsvRecord[];
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    return invalidFile(
      Number(error.lines ?? 1),
      'Malformed CSV record. Check delimiters and double quotes.',
    );
  }
  const [header, ...body] = records;
  if (!header) return invalidFile(1, 'Expected a header row and at least one product');
  const columns = header.record;
  if (
    new Set(columns).size !== columns.length ||
    columns.some((column) => !allowedHeaders.has(column)) ||
    PRODUCT_IMPORT_COLUMNS.some((column) => !columns.includes(column))
  ) {
    return invalidFile(
      header.info.lines,
      `Expected each of ${PRODUCT_IMPORT_COLUMNS.join(', ')} once, with optional description`,
    );
  }
  if (body.length === 0) return invalidFile(header.info.lines, 'Expected at least one product');
  if (body.length > MAX_PRODUCT_IMPORT_ROWS) {
    return invalidFile(
      body[MAX_PRODUCT_IMPORT_ROWS]!.info.lines,
      `CSV must contain at most ${MAX_PRODUCT_IMPORT_ROWS} products`,
    );
  }
  const errors: ProductImportIssue[] = [];
  const rows: ImportInputRow[] = [];
  const seen = new Set<string>();
  for (const record of body) {
    const input = parseRow(record, columns, digits, errors);
    if (!input) continue;
    if (seen.has(input.product.sku)) {
      errors.push({
        row: input.row,
        path: 'sku',
        message: `Duplicate SKU ${input.product.sku} in this file`,
      });
      continue;
    }
    seen.add(input.product.sku);
    rows.push(input);
  }
  return { rows, errors };
}
