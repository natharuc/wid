// Where a credential is replaced. The value in a conversation cannot be taken back, so it only
// stops being a risk when the service that issued it no longer accepts it.
const advice: Record<string, string> = {
  'anthropic-key-v1': 'Delete the key in the Claude Console, under API keys, and create another.',
  'openai-key-v1': 'Delete the key in the OpenAI platform, under API keys, and create another.',
  'ai-provider-key-v1': 'Delete the key in the console of the AI provider and create another.',
  'aws-access-key-v1':
    'In AWS IAM, open the user, create another access key and deactivate this one.',
  'azure-storage-key-v1':
    'In the Azure portal, open the storage account, then Access keys, and rotate the key.',
  'azure-shared-signature-v1':
    'Rotate the storage key that signed it, or change its stored access policy.',
  'azure-client-secret-v1':
    'In Microsoft Entra ID, open App registrations, then Certificates & secrets, and replace it.',
  'azure-devops-token-v1':
    'In Azure DevOps, open User settings, then Personal access tokens, and revoke it.',
  'connection-string-password-v1': 'Change the password of this user in the database or service.',
  'database-url-password-v1': 'Change the password of this user in the database.',
  'url-password-v1': 'Change the password of this user in the service.',
  'github-token-shape-v1':
    'In GitHub, open Settings, then Developer settings, delete the token and create another.',
  'gitlab-token-v1': 'In GitLab, open Preferences, then Access tokens, and revoke it.',
  'google-api-key-shape-v1':
    'In the Google Cloud console, open APIs & Services, then Credentials, and replace the key.',
  'google-oauth-secret-v1':
    'In the Google Cloud console, open APIs & Services, then Credentials, and replace the secret.',
  'slack-token-v1': 'In the settings of the Slack app, revoke the token and install the app again.',
  'discord-token-v1': 'In the Discord developer portal, open the bot and reset its token.',
  'telegram-token-v1': 'Send /revoke to @BotFather in Telegram and choose the bot.',
  'payment-provider-key-v1': 'Roll the key in the dashboard of the payment provider.',
  'package-registry-token-v1': 'Revoke the token in your account on the package registry.',
  'platform-token-v1': 'Revoke the token in the settings of the platform that issued it.',
  'private-key-header-v1':
    'Create another key pair and remove the old public key wherever it is accepted.',
  'signed-token-v1':
    'If it has not expired, end the session or revoke the token in the service that issued it.',
  'authorization-bearer-v1':
    'If it has not expired, end the session or revoke the token in the service that issued it.',
};

export const replacementAdvice = (ruleId: string) =>
  advice[ruleId] ?? 'Replace it in the service that issued it.';
