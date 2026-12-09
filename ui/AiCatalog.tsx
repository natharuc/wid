import { useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { AiCatalogRule } from '../src/domain/ai-usage';
import { NetworkReportTable } from './NetworkReportTable';
import { useNetworkReport } from './useNetworkReport';
import { useNetworkWrite } from './useNetworkWrite';

interface CatalogReport {
  version: number;
  revision: number;
  rules: AiCatalogRule[];
  custom: AiCatalogRule[];
}

type DraftRule = Omit<AiCatalogRule, 'aliases' | 'domains'> & {
  aliasesText: string;
  domainsText: string;
};

interface CatalogDraft {
  revision: number;
  rules: DraftRule[];
}

const categories = {
  browser: 'Browser',
  desktop: 'Desktop',
  'ide-cli': 'IDE or CLI',
  'api-gateway': 'API gateway',
  'local-inference': 'Local inference',
} satisfies Record<AiCatalogRule['category'], string>;

function editableRule({ aliases, domains, ...rule }: AiCatalogRule): DraftRule {
  return { ...rule, aliasesText: aliases.join(', '), domainsText: domains.join(', ') };
}

function list(value: string) {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function AiCatalog({
  accessKey,
  lock,
}: {
  accessKey: string;
  lock: (message: string) => void;
}) {
  const report = useNetworkReport<CatalogReport>(accessKey, 'catalog', lock);
  const update = useNetworkWrite(lock, accessKey);
  const [draft, setDraft] = useState<CatalogDraft>();
  const [validation, setValidation] = useState('');
  const catalog = report.data;

  function startEdit() {
    if (!catalog) return;
    setDraft({ revision: catalog.revision, rules: catalog.custom.map(editableRule) });
    setValidation('');
  }

  function changeRule(index: number, values: Partial<DraftRule>) {
    setDraft(
      (current) =>
        current && {
          ...current,
          rules: current.rules.map((rule, position) =>
            position === index ? { ...rule, ...values } : rule,
          ),
        },
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const rules = draft.rules.map(({ aliasesText, domainsText, ...rule }) => ({
      ...rule,
      aliases: list(aliasesText),
      domains: list(domainsText),
    }));
    if (rules.some((rule) => rule.aliases.length + rule.domains.length === 0)) {
      setValidation('Every custom rule requires at least one application alias or domain.');
      return;
    }
    if (rules.some((rule) => rule.aliases.length > 24 || rule.domains.length > 24)) {
      setValidation('Each custom rule accepts up to 24 application aliases and 24 domains.');
      return;
    }
    setValidation('');
    const saved = await update.save('catalog', { revision: draft.revision, rules }, 'PUT');
    report.refresh();
    if (saved) setDraft(undefined);
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap justify-between items-center gap-3">
        <p className="text-sm text-base-content/70">
          Current snapshots match exact process aliases. Domain rules require DNS evidence.
        </p>
        {catalog && !draft && (
          <button className="btn btn-outline btn-sm" type="button" onClick={startEdit}>
            Edit custom rules
          </button>
        )}
      </div>
      {report.loading && (
        <p className="text-sm" role="status">
          Loading classification catalog…
        </p>
      )}
      {report.failed && (
        <p className="alert alert-warning alert-soft text-sm" role="status">
          Could not refresh classification catalog.
        </p>
      )}
      {draft && (
        <form
          className="card border border-base-300 bg-base-100"
          onSubmit={(event) => void submit(event)}
        >
          <div className="card-body p-4 sm:p-6 gap-3">
            <h3 className="card-title text-base">Custom rules</h3>
            <p className="text-sm text-base-content/70">
              Custom rules take precedence over bundled rules with the same alias.
            </p>
            {draft.rules.map((rule, index) => (
              <CatalogRuleFields
                key={index}
                rule={rule}
                index={index}
                onChange={(changes) => changeRule(index, changes)}
                remove={() =>
                  setDraft({
                    ...draft,
                    rules: draft.rules.filter((_, position) => position !== index),
                  })
                }
              />
            ))}
            {(validation || update.error) && (
              <p className="alert alert-error alert-soft text-sm" role="alert">
                {validation || update.error}
              </p>
            )}
            <div className="card-actions">
              <button
                type="button"
                className="btn btn-outline"
                disabled={update.busy || draft.rules.length >= 64}
                onClick={() =>
                  setDraft({
                    ...draft,
                    rules: [
                      ...draft.rules,
                      {
                        id: '',
                        service: '',
                        category: 'desktop',
                        aliasesText: '',
                        domainsText: '',
                      },
                    ],
                  })
                }
              >
                <Plus size={16} aria-hidden="true" />
                Add catalog rule
              </button>
              <button className="btn btn-primary" disabled={update.busy}>
                Save custom rules
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setDraft(undefined);
                  report.refresh();
                }}
                disabled={update.busy}
              >
                Discard changes
              </button>
            </div>
          </div>
        </form>
      )}
      {catalog && (
        <NetworkReportTable
          title="Classification catalog"
          rows={[
            ...catalog.custom.map((rule) => ({ ...rule, scope: 'Custom' })),
            ...catalog.rules.map((rule) => ({ ...rule, scope: 'Bundled' })),
          ]}
          rowKey={(row) => `${row.scope}:${row.id}`}
          columns={[
            { label: 'Rule', cell: (row) => row.id },
            { label: 'Service', cell: (row) => row.service },
            { label: 'Category', cell: (row) => categories[row.category] },
            { label: 'Application aliases', cell: (row) => row.aliases.join(', ') || 'None' },
            { label: 'Domains', cell: (row) => row.domains.join(', ') || 'None' },
            { label: 'Source', cell: (row) => row.scope },
          ]}
          emptyMessage="No classification rules available."
        />
      )}
    </section>
  );
}

function CatalogRuleFields({
  rule,
  index,
  onChange,
  remove,
}: {
  rule: DraftRule;
  index: number;
  onChange: (values: Partial<DraftRule>) => void;
  remove: () => void;
}) {
  return (
    <fieldset className="grid grid-cols-1 gap-x-3 sm:grid-cols-2 lg:grid-cols-3 border-t border-base-300 pt-2">
      <legend className="sr-only">{`Catalog rule ${index + 1}`}</legend>
      <label className="fieldset">
        <span className="fieldset-legend">Rule ID</span>
        <input
          className="input w-full"
          value={rule.id}
          maxLength={60}
          pattern="[a-z0-9\-]+"
          onChange={(event) => onChange({ id: event.target.value })}
          required
        />
      </label>
      <label className="fieldset">
        <span className="fieldset-legend">Service</span>
        <input
          className="input w-full"
          value={rule.service}
          maxLength={100}
          onChange={(event) => onChange({ service: event.target.value })}
          required
        />
      </label>
      <label className="fieldset">
        <span className="fieldset-legend">Category</span>
        <select
          className="select w-full"
          value={rule.category}
          onChange={(event) =>
            onChange({ category: event.target.value as AiCatalogRule['category'] })
          }
        >
          {Object.entries(categories).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="fieldset">
        <span className="fieldset-legend">Application aliases</span>
        <input
          className="input w-full"
          value={rule.aliasesText}
          maxLength={1600}
          onChange={(event) => onChange({ aliasesText: event.target.value })}
          placeholder="Separate with commas"
        />
      </label>
      <label className="fieldset">
        <span className="fieldset-legend">Domains</span>
        <input
          className="input w-full"
          value={rule.domainsText}
          maxLength={6200}
          onChange={(event) => onChange({ domainsText: event.target.value })}
          placeholder="Separate with commas"
        />
      </label>
      <div className="flex items-end">
        <button
          type="button"
          className="btn btn-ghost mb-1"
          aria-label={`Remove catalog rule ${index + 1}`}
          onClick={remove}
        >
          <Trash2 size={16} aria-hidden="true" />
          Remove rule
        </button>
      </div>
    </fieldset>
  );
}
