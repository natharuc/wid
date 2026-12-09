import { networkPageHref } from './network-routes';
import { NetworkLink } from './NetworkLink';

export function NetworkEvidenceCoverage({
  showTextCheckLink = true,
}: {
  showTextCheckLink?: boolean;
}) {
  return (
    <section
      className="card rounded-box border border-base-300 bg-base-100"
      aria-labelledby="network-evidence-heading"
    >
      <div className="card-body gap-4 p-4 sm:p-6">
        <div className="space-y-1">
          <h3 id="network-evidence-heading" className="text-base font-semibold">
            Evidence coverage
          </h3>
          <p className="text-sm text-base-content/70">
            Alerts use connection metadata. The request counter reports volume for the selected
            period.
          </p>
        </div>
        <dl className="divide-y divide-base-300 text-sm">
          <div className="grid gap-1 py-3 first:pt-0 sm:grid-cols-[1fr_2fr] sm:gap-4">
            <dt className="font-medium">Sensitive data sharing</dt>
            <dd className="space-y-1">
              <span className="badge badge-outline badge-sm">Unverified</span>
              <p className="text-base-content/75">
                Check selected text locally for credentials and personal data.
              </p>
              {showTextCheckLink && (
                <NetworkLink
                  href={networkPageHref('check')}
                  className="link link-hover link-primary inline-block"
                >
                  Open local text check
                </NetworkLink>
              )}
            </dd>
          </div>
          <div className="grid gap-1 py-3 sm:grid-cols-[1fr_2fr] sm:gap-4">
            <dt className="font-medium">Confidential business information</dt>
            <dd className="space-y-1">
              <span className="badge badge-outline badge-sm">Unverified</span>
              <p className="text-base-content/75">
                Verification requires the material that was shared and the rules for who can receive
                it.
              </p>
            </dd>
          </div>
          <div className="grid gap-1 py-3 sm:grid-cols-[1fr_2fr] sm:gap-4">
            <dt className="font-medium">Local file access</dt>
            <dd className="space-y-1">
              <span className="badge badge-outline badge-sm">Not monitored</span>
              <p className="text-base-content/75">
                Determining whether access was permitted requires file-access records and the
                applicable policy.
              </p>
            </dd>
          </div>
          <div className="grid gap-1 pt-3 sm:grid-cols-[1fr_2fr] sm:gap-4">
            <dt className="font-medium">Request usefulness</dt>
            <dd className="space-y-1">
              <span className="badge badge-outline badge-sm">Not assessed</span>
              <p className="text-base-content/75">
                Usefulness depends on the task and its outcome.
              </p>
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
