import type { NetworkFinding } from '../src/domain/network-risk';

export const networkFindingCopy = {
  'approval-review': {
    label: 'App policy needs review',
    description: 'WID saw network activity while the app’s local policy was set to Review.',
    review: 'Check the app’s rule in Data Protection. Repeat alerts can refer to the same rule.',
  },
  'new-public-destination': {
    label: 'First-seen internet destination',
    description:
      'A public address appeared for this app for the first time in the saved network history.',
    review:
      'Check whether this destination is expected for the app. Routine services can use new addresses.',
  },
  'policy-deny': {
    label: 'Activity against local policy',
    description: 'WID saw network activity for an app or service marked Deny in the local policy.',
    review:
      'Check the rule and investigate the flagged activity. WID reports these events for review.',
  },
  'outbound-threshold': {
    label: 'Outbound traffic above limit',
    description: 'The number of bytes sent in a measured sample exceeded the local threshold.',
    review:
      'Review the measured transfer size and check whether the app was expected to send that much data.',
  },
} satisfies Record<
  NetworkFinding['ruleId'],
  { label: string; description: string; review: string }
>;
