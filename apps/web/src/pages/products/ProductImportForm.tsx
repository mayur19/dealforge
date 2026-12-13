import {
  formatMoney,
  MAX_PRODUCT_CSV_LENGTH,
  PRODUCT_IMPORT_COLUMNS,
  productImportConflictSchema,
  productImportIssueSchema,
  type ProductImportConflict,
  type ProductImportIssue,
  type ProductImportResult,
} from '@dealforge/shared';
import { useState } from 'react';
import { api, ApiError } from '../../api/client';

interface Props {
  readonly currency: string;
  readonly onImported: (result: ProductImportResult) => void;
}

class CsvReadError extends Error {}

function readCsv(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        resolve(new TextDecoder('utf-8', { fatal: true }).decode(reader.result as ArrayBuffer));
      } catch {
        reject(new CsvReadError('The CSV file must use valid UTF-8.'));
      }
    };
    reader.onerror = () => reject(new CsvReadError('Could not read the CSV file.'));
    reader.readAsArrayBuffer(file);
  });
}

const actionLabels = { CREATE: 'Create', UPDATE: 'Update', SKIP: 'Skip' } as const;
const validationIssues = productImportIssueSchema.array();

function ImportErrors({ errors }: { readonly errors: readonly ProductImportIssue[] }) {
  if (errors.length === 0) return null;
  return (
    <ul className="alert alert--error" aria-label="CSV validation errors">
      {errors.map(({ row, path, message }, index) => (
        <li key={`${row}-${path}-${index}`}>
          Row {row}, {path}: {message}
        </li>
      ))}
    </ul>
  );
}

function Preview({
  result,
  currency,
}: {
  readonly result: ProductImportResult;
  readonly currency: string;
}) {
  return (
    <div className="stack form-grid__wide">
      <p role="status">
        Preview: {result.created} to create, {result.updated} to update, {result.skipped} to skip.
      </p>
      <ImportErrors errors={result.errors} />
      {result.rows.length > 0 ? (
        <div className="table-wrap">
          <table className="table" aria-label="Import preview">
            <thead>
              <tr>
                <th scope="col">Row</th>
                <th scope="col">SKU</th>
                <th scope="col">Name</th>
                <th scope="col">Category</th>
                <th scope="col">Type</th>
                <th scope="col">Unit</th>
                <th scope="col">Description</th>
                <th scope="col">List price</th>
                <th scope="col">Unit cost</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((entry) => (
                <tr key={entry.row}>
                  <td>{entry.row}</td>
                  <td>{entry.sku}</td>
                  <td>{entry.name}</td>
                  <td>{entry.category}</td>
                  <td>{entry.type}</td>
                  <td>{entry.unit}</td>
                  <td>{entry.description ?? (entry.action === 'UPDATE' ? 'Unchanged' : '')}</td>
                  <td className="num">{formatMoney(entry.listPriceMinor, currency)}</td>
                  <td className="num">{formatMoney(entry.unitCostMinor, currency)}</td>
                  <td>{actionLabels[entry.action]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

export function ProductImportForm({ currency, onImported }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [policy, setPolicy] = useState<ProductImportConflict>('SKIP');
  const [preview, setPreview] = useState<{ csv: string; result: ProductImportResult } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<readonly ProductImportIssue[]>([]);
  const canCommit = Boolean(preview?.result.rows.length && preview.result.errors.length === 0);

  function invalidatePreview() {
    setPreview(null);
    setError(null);
    setIssues([]);
  }

  async function submit(dryRun: boolean) {
    if (pending || (dryRun ? !file : !canCommit)) return;
    const confirmed = preview;
    if (dryRun) invalidatePreview();
    else {
      setError(null);
      setIssues([]);
    }
    setPending(true);
    try {
      const csv = dryRun ? await readCsv(file!) : confirmed!.csv;
      if (csv.length === 0 || csv.length > MAX_PRODUCT_CSV_LENGTH) {
        setError(
          `Choose a nonempty CSV of at most ${MAX_PRODUCT_CSV_LENGTH.toLocaleString()} characters.`,
        );
        return;
      }
      const result = await api.post<ProductImportResult>(`/products/import?dryRun=${dryRun}`, {
        csv,
        onConflict: policy,
      });
      if (dryRun) setPreview({ csv, result });
      else {
        setPreview(null);
        onImported(result);
      }
    } catch (cause) {
      if (cause instanceof ApiError) {
        const rowErrors = validationIssues.safeParse(cause.body.details);
        if (rowErrors.success) setIssues(rowErrors.data);
        setError(cause.body.message);
      } else if (cause instanceof CsvReadError) {
        setError(cause.message);
      } else {
        setError('Could not read or import the CSV. Try again.');
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      className="card form-grid"
      aria-label="Import products from CSV"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(true);
      }}
    >
      <h2 className="form-grid__title">Import products from CSV</h2>
      <p className="form-grid__wide muted">
        Use UTF-8 and these column names: {PRODUCT_IMPORT_COLUMNS.join(', ')}. Add description if
        needed. Prices use {currency}.
      </p>
      <label className="field">
        <span>Product CSV</span>
        <input
          type="file"
          accept=".csv,text/csv"
          disabled={pending}
          onChange={(event) => {
            setFile(event.currentTarget.files?.[0] ?? null);
            invalidatePreview();
          }}
        />
      </label>
      <label className="field">
        <span>Existing SKUs</span>
        <select
          value={policy}
          disabled={pending}
          onChange={(event) => {
            setPolicy(productImportConflictSchema.parse(event.currentTarget.value));
            invalidatePreview();
          }}
        >
          <option value="SKIP">Skip existing products</option>
          <option value="UPDATE">Update existing products</option>
        </select>
      </label>
      {error ? (
        <p className="alert alert--error form-grid__wide" role="alert">
          {error}
        </p>
      ) : null}
      <ImportErrors errors={issues} />
      {preview ? <Preview result={preview.result} currency={currency} /> : null}
      <div className="form-grid__wide">
        <button type="submit" className="btn btn--ghost" disabled={!file || pending}>
          Preview import
        </button>{' '}
        <button
          type="button"
          className="btn btn--primary"
          disabled={!canCommit || pending}
          onClick={() => void submit(false)}
        >
          Commit import
        </button>
        {pending ? <p role="status">Processing CSV…</p> : null}
      </div>
    </form>
  );
}
