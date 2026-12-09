import { useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { NetworkRiskPolicy } from '../src/domain/network-risk';
import { useNetworkReport } from './useNetworkReport';
import { useNetworkWrite } from './useNetworkWrite';

type PolicyRule = NetworkRiskPolicy['rules'][number];

export function ProtectionRules({
  accessKey,
  lock,
}: {
  accessKey: string;
  lock: (message: string) => void;
}) {
  const report = useNetworkReport<NetworkRiskPolicy>(accessKey, 'rules', lock);
  const update = useNetworkWrite(lock, accessKey);
  const [draft, setDraft] = useState<NetworkRiskPolicy>();
  const policy = draft ?? report.data;

  const apply = (changes: Partial<NetworkRiskPolicy>) => {
    if (policy) setDraft({ ...policy, ...changes });
  };

  function updateRule(index: number, changes: Partial<PolicyRule>) {
    if (policy)
      apply({
        rules: policy.rules.map((rule, position) =>
          position === index ? { ...rule, ...changes } : rule,
        ),
      });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const saved = await update.save('rules', draft, 'PUT');
    report.refresh();
    if (saved) setDraft(undefined);
  }

  return (
    <section className="card bg-base-100 border border-base-300">
      <form className="card-body p-4 sm:p-6 gap-3" onSubmit={(event) => void submit(event)}>
        <h2 className="card-title text-base">Review policy</h2>
        <p className="text-sm text-base-content/70">
          Report-only rules assign Allow, Review or Deny to exact application or service names.
        </p>
        {report.loading && (
          <p className="text-sm" role="status">
            Loading review policy…
          </p>
        )}
        {report.failed && (
          <p className="alert alert-warning alert-soft text-sm" role="status">
            Could not refresh review policy.
          </p>
        )}
        {policy && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="fieldset">
                <span className="fieldset-legend">Repeat alert cooldown (minutes)</span>
                <input
                  className="input w-full"
                  type="number"
                  min={1}
                  max={1440}
                  step={1}
                  value={policy.cooldownMinutes}
                  onChange={(event) => apply({ cooldownMinutes: event.target.valueAsNumber })}
                  required
                />
              </label>
              <label className="fieldset">
                <span className="fieldset-legend">Outbound threshold (bytes)</span>
                <input
                  className="input w-full"
                  type="text"
                  inputMode="numeric"
                  pattern="0|[1-9][0-9]{0,19}"
                  maxLength={20}
                  value={policy.outboundThresholdBytes ?? ''}
                  onChange={(event) =>
                    apply({ outboundThresholdBytes: event.target.value || null })
                  }
                />
                <span className="label whitespace-normal">
                  Requires a collector with transfer counters.
                </span>
              </label>
            </div>
            {policy.rules.map((rule, index) => (
              <PolicyRuleFields
                key={index}
                rule={rule}
                index={index}
                onChange={(changes) => updateRule(index, changes)}
                remove={() =>
                  apply({ rules: policy.rules.filter((_, position) => position !== index) })
                }
              />
            ))}
            {update.error && (
              <p className="alert alert-error alert-soft text-sm" role="alert">
                {update.error}
              </p>
            )}
            <div className="card-actions">
              <button
                type="button"
                className="btn btn-outline"
                disabled={update.busy || policy.rules.length >= 96}
                onClick={() =>
                  apply({
                    rules: [
                      ...policy.rules,
                      { subject: 'application', name: '', decision: 'review' },
                    ],
                  })
                }
              >
                <Plus size={16} aria-hidden="true" />
                Add rule
              </button>
              {draft && (
                <>
                  <button className="btn btn-primary" disabled={update.busy}>
                    Save policy
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={update.busy}
                    onClick={() => {
                      setDraft(undefined);
                      report.refresh();
                    }}
                  >
                    Discard changes
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </form>
    </section>
  );
}

function PolicyRuleFields({
  rule,
  index,
  onChange,
  remove,
}: {
  rule: PolicyRule;
  index: number;
  onChange: (changes: Partial<PolicyRule>) => void;
  remove: () => void;
}) {
  return (
    <fieldset className="grid grid-cols-1 gap-2 sm:grid-cols-[8rem_minmax(0,1fr)_7rem_auto] sm:items-end border-t border-base-300 pt-3">
      <legend className="sr-only">{`Policy rule ${index + 1}`}</legend>
      <label className="fieldset">
        <span className="fieldset-legend">Subject</span>
        <select
          className="select w-full"
          value={rule.subject}
          onChange={(event) => onChange({ subject: event.target.value as PolicyRule['subject'] })}
        >
          <option value="application">Application</option>
          <option value="service">Service</option>
        </select>
      </label>
      <label className="fieldset">
        <span className="fieldset-legend">Exact name</span>
        <input
          className="input w-full"
          value={rule.name}
          maxLength={64}
          onChange={(event) => onChange({ name: event.target.value })}
          required
        />
      </label>
      <label className="fieldset">
        <span className="fieldset-legend">Decision</span>
        <select
          className="select w-full"
          value={rule.decision}
          onChange={(event) => onChange({ decision: event.target.value as PolicyRule['decision'] })}
        >
          <option value="allow">Allow</option>
          <option value="review">Review</option>
          <option value="deny">Deny</option>
        </select>
      </label>
      <button
        type="button"
        className="btn btn-ghost mb-1"
        aria-label={`Remove policy rule ${index + 1}`}
        onClick={remove}
      >
        <Trash2 size={16} aria-hidden="true" />
        <span className="sm:hidden">Remove rule</span>
      </button>
    </fieldset>
  );
}
