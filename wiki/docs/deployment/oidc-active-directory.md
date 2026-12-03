---
sidebar_position: 2.9
title: OIDC with Active Directory
description: Sign in to ProjectAchilles with Active Directory accounts by putting an OpenID Connect provider in front of AD - Keycloak with LDAP user federation, or AD FS - and mapping AD groups to console roles.
---

# OIDC with Active Directory

Active Directory on its own does not speak OpenID Connect, and ProjectAchilles
never takes a password or binds to LDAP itself. To sign in with AD accounts,
put an OIDC provider in front of AD and point the console's
[OIDC sign-in](./oidc-sign-in) at that provider. Two common choices:

- **[Keycloak with LDAP user federation](#keycloak)**: Keycloak reads users
  and groups from AD and signs people in with their AD password.
  **Recommended.**
- **[AD FS](#ad-fs)**, if your organization already runs it.

If your AD is already synchronised to Microsoft Entra ID, use
[Entra ID](./oidc-entra-id) directly instead: that route is validated end to
end.

:::info[What was validated]
Keycloak was validated live with ProjectAchilles (see
[Keycloak](./oidc-keycloak)), with users of its own. The LDAP federation
step on this page, and AD FS, were **not** tested against Active Directory
with ProjectAchilles. Try a sign-in for each role, a person with no role, and
a disabled account (below) before you rely on either.
:::

Whatever sits in front of AD, the console needs the same four things from
it:

1. a **confidential client** with a client secret, using the authorization
   code flow, with the redirect URI
   `https://achilles.example.com/api/auth/oidc/callback`;
2. the person's console role as a value in a claim of the **ID token**
   (`roles` by default, or the name you set in `OIDC_ROLE_CLAIM`), matching
   `OIDC_ROLE_MAP`;
3. a **refresh token**, so the console can re-check each person every
   `OIDC_REVALIDATE_MINUTES` (see
   [When access ends](./oidc-sign-in#when-access-ends));
4. a refusal of that refresh token once the account is disabled, so the
   re-check ends their access.

## Keycloak with LDAP user federation \{#keycloak}

Set up the realm, the client, the client roles and the roles mapper as on
the [Keycloak page](./oidc-keycloak), steps 1 to 4. Then connect AD and turn
AD groups into the console's client roles.

### Connect AD

In the realm, open **User federation** and add an **LDAP** provider:

- **Vendor:** Active Directory.
- **Connection URL:** `ldaps://dc01.example.org:636`. Use LDAPS: Keycloak
  sends AD the passwords people type. Keycloak must trust the domain
  controllers' certificate (a Keycloak setting, not a console one).
- **Bind type:** simple, with a **Bind DN** and **Bind credentials** of a
  service account that can read users and groups and nothing more.
- **Edit mode:** `READ_ONLY`. AD stays the source of truth.
- **Users DN:** the OU that holds the people who may use the console, for
  example `OU=Staff,DC=example,DC=org`.
- **Username LDAP attribute:** `sAMAccountName` (or `userPrincipalName`),
  whichever people type to sign in.

Save, then test the connection and the bind from the same page.

### Turn AD groups into console roles

Create four AD groups, for example `Achilles-Admins`, `Achilles-Operators`,
`Achilles-Analysts` and `Achilles-Explorers`, in one OU, and add people to
them. Then, on the LDAP provider's **Mappers** tab, add a mapper of type
**role-ldap-mapper**:

- **LDAP Roles DN:** the OU that holds the four groups;
- **Role Name LDAP Attribute:** `cn`;
- **Role Object Classes:** `group`;
- **Membership LDAP Attribute:** `member`;
- **Mode:** `READ_ONLY`;
- **Use Realm Roles Mapping:** Off;
- **Client ID:** the console's client (`achilles`).

Each group becomes a client role of the console's client with the group's
name, and the roles mapper from the Keycloak page puts it into the ID token's
`roles` claim. Map the group names to console roles:

```bash
OIDC_ROLE_MAP='admin=Achilles-Admins,operator=Achilles-Operators,analyst=Achilles-Analysts,explorer=Achilles-Explorers'
```

Values are compared case for case, so write them exactly as the groups are
named. You can delete the four client roles you created by hand on the
Keycloak page, or keep them for people who are not in AD.

### Check before going live

- **The `offline_access` role.** Federated users may not get the realm's
  default roles. A user without the `offline_access` role cannot sign in
  (the backend logs `error="not_allowed"`). Check one federated user's
  **Role mapping** tab; if `default-roles-<realm>` is missing, assign it
  (see [Keycloak: refresh tokens](./oidc-keycloak#refresh-tokens)).
- **A disabled AD account must end access.** Disable a test account in AD,
  wait one `OIDC_REVALIDATE_MINUTES`, and check that its next console request
  fails and the backend logs `was marked inactive`. If it keeps access,
  Keycloak is not refusing the refresh token for disabled AD accounts; fix
  that in Keycloak before relying on it.
- **A person removed from every group** must land on "Your account has no
  role in this console." at their next sign-in or re-check.

## AD FS \{#ad-fs}

:::warning[Check the roles claim first]
The console reads roles from the **ID token** only, and its callback accepts
the provider's answer in the address (the default `query` response mode);
it does not accept `response_mode=form_post`. Microsoft documents that AD FS
adds extra claims, such as roles, to the ID token only with
`response_mode=form_post` (and the `allatclaims` scope)
([AD FS OpenID Connect/OAuth concepts](https://learn.microsoft.com/windows-server/identity/ad-fs/development/ad-fs-openid-connect-oauth-concepts#customize-id-token-extra-claims-in-id-token)).
If your AD FS does not put the role claim into the ID token for this
client, every person lands on "Your account has no role in this console.",
and you should use [Keycloak](#keycloak) in front of AD instead.
:::

The outline, for AD FS 2019 or later:

1. **Application group.** In AD FS Management, right-click **Application
   Groups** → **Add Application Group** → template **Server application
   accessing a web API**.
   - **Server application:** note the **Client Identifier**
     (`<client-id>`) and add the redirect URI
     `https://achilles.example.com/api/auth/oidc/callback`.
   - **Configure Application Credentials:** **Generate a shared secret**
     (`<client-secret>`). Copy it straight into the installer or
     `deploy.config.env`.
   - **Configure Web API:** use the Client Identifier as the identifier.
   - **Access control policy:** permit the people who may use the console.
   - **Configure Application Permissions:** `openid`, `profile`, `email`,
     `allatclaims`.
2. **Role claim.** On the web API's **Issuance Transform Rules**, add a rule
   from the template **Send Group Membership as a Claim** for each console
   role: the AD group, outgoing claim type **Role**, and the value (for
   example `admin`). Find out which name the claim has in the ID token
   (AD FS writes the Role claim type as `role`) and set `OIDC_ROLE_CLAIM` to
   it.
3. **Issuer.** `https://adfs.example.org/adfs`. If AD FS uses a certificate
   from your organization's own certificate authority, give that CA's
   certificate in `OIDC_CA_CERT_FILE` (see
   [Keycloak: a private CA](./oidc-keycloak#private-ca); the same rules
   apply). Never turn certificate checks off.
4. **Refresh tokens.** Microsoft documents that, without device
   authentication or "keep me signed in", AD FS issues one refresh token and
   no new ones on refresh, valid for its SSO lifetime
   ([refresh token lifetimes](https://learn.microsoft.com/windows-server/identity/ad-fs/development/ad-fs-openid-connect-oauth-concepts#refresh-token-lifetimes)).
   The console keeps using that one token; once AD FS stops accepting it,
   the person's next re-check fails and they sign in again.
5. Configure the console as for any provider (installer wizard, or
   `deploy.config.env`), with `OIDC_ROLE_CLAIM` and `OIDC_ROLE_MAP` set to
   what step 2 produces.

Run the same checks as for Keycloak: a sign-in per role, a person with no
role, and a disabled account.

## Claim names \{#claim-names}

| Route | The claim | `OIDC_ROLE_CLAIM` | `OIDC_ROLE_MAP` values |
|---|---|---|---|
| Keycloak, role-ldap-mapper + User Client Role mapper | `roles` (a list) | `roles` (default) | the AD group names |
| Keycloak, realm roles instead of client roles | `realm_access.roles`, if your mapper adds it to the ID token | `realm_access.roles` | the role names |
| AD FS, Send Group Membership as a Claim | the Role claim (`role`) | `role` | the values the rules send |
| Entra ID (AD synchronised to Entra) | `roles` | `roles` (default) | the app role Values |
