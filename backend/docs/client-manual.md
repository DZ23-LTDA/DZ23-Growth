# DZ23 Client Manual

## What DZ23 Does

DZ23 is an enterprise command center for companies that need workspace,
customer, billing, automation and AI assistance in one platform.

The first production-ready foundation includes:

- secure login;
- workspace access control;
- plan and license validation;
- feature-based module access;
- Sofia AI channel foundation;
- WhatsApp integration foundation;
- audit-ready backend operations.

## First Access

1. Open `https://app.dz23.com.br`.
2. Sign in with the account provided by the DZ23 team.
3. Confirm the workspace/company shown after login.
4. Open the dashboard.
5. Open Plans to review plan, license and available features.

## Plans and Billing

The Plans page shows:

- current license status;
- available plans;
- enabled and blocked features;
- plan limits;
- checkout/upgrade action;
- billing portal action when the configured provider supports it.

Stripe is the only checkout and billing portal provider. If the portal is not
available, the app will show a controlled message.

## Feature Access

Some modules are available only in specific plans. When a feature is not
available, the app sends the user to Plans instead of silently failing.

Platform owners can access administrative areas for operational purposes.

## Sofia

Sofia is the DZ23 AI assistant. Depending on the enabled plan and channel setup,
Sofia can support conversations through:

- app/web chat;
- WhatsApp Meta;
- Evolution instances.

Sofia native is the only production path for customer replies.

If Sofia cannot route a message safely, the message must go to human handling
instead of mixing tenant/company context.

## Security

DZ23 will never ask the client to send passwords, tokens or API keys through
public chat. Secrets must be configured only in approved secure environments.

## Support

For support, provide:

- workspace/company name;
- approximate date/time;
- affected module;
- screenshot without secrets;
- request ID when available.

Do not send passwords, tokens, cookies, payment card data or provider API keys.
