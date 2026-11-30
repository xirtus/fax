# Leeloo Passport sign-in for Fax

Use the existing Passport sign-in session to open an enrolled Fax project in the browser or approve the native SexOS client. This is a same-origin integration with the actual Passport session verifier. Fax does not authenticate with a display name, profile stamp, forwarded identity header, or a browser-supplied role.

## Configure the two services

1. Keep the existing Passport service, its HTTPS origin, and its WebAuthn relying party. At that same origin, route `/auth/leeloo`, `/auth/leeloo.js`, `/auth/leeloo/device`, and the normal Fax web, API, and artifact routes to the loopback Fax server. Preserve the canonical HTTP `Host` header and the Passport session cookie. Keep the Passport login and `/v1/…` routes on Passport. This integration uses the same origin to keep a host-only cookie and existing passkeys working.
2. Give Fax a dedicated PostgreSQL account with read access to `passport_sessions.token_hash`, `principal_id`, and `expires_at` in that Passport installation. Put its connection URI in the local `FAX_LEELOO_DATABASE_URL` environment. The entry does not need Passport’s production encryption key or permission to change PostgreSQL.
3. In Fax, register the member and add them to the project. Enroll the exact immutable Passport principal ID through an operator-owned JSON file outside the repository. Choose a dedicated Fax member for the person, with the maximum role and project that they need.

```json
{
  "origin": "https://passport.example.com",
  "loginPath": "/login",
  "enrollments": [
    {
      "principalId": "immutable-passport-account-id",
      "projectId": "1e466a56-f9d5-494c-8361-ea3a7f628895",
      "username": "local-human",
      "role": "chat",
      "label": "Team workspace"
    }
  ]
}
```

The entry accepts `chat`, `plan`, and `code` mappings, each capped by the current Fax membership. It has no operator or device enrollment. Use the existing Tether path for device grants.

Run the opt-in server in place of `npm start`. Set the customary Fax environment settings for the persistent hub. The deployment must have access to the pinned public Git dependency and its npm dependencies.

```sh
npm ci --prefix integrations/leeloo
node integrations/leeloo/start.mjs --config /absolute/local/path/leeloo-fax.json
```

Open `/auth/leeloo` on the configured Passport origin. If you are signed out, follow the Passport login link and return to the Fax entry. Select an enrolled project. Fax retains its own scoped credential in the browser tab and keeps the two services’ sessions separate. A Fax bearer issued by this entry expires in five minutes and can be revoked by a Fax operator. Passport sign-out stops new exchanges. An already issued bearer remains valid until its Fax expiry or revocation.

## Pair the native SexOS app

Enter the configured HTTPS Fax address in the native app and select **Leeloo sign-in**. Open the exact address the app shows in a browser where you can sign in to Passport. Select the enrolled project, enter the code displayed on the device, and confirm it matches before approving. The browser receives an approval confirmation. The native app redeems the approval over HTTPS for its own five-minute project grant. If the grant expires, pair again. Manual scoped-token sign-in is also available.

Pending device codes expire in five minutes and are lost when Fax restarts. Route all three pairing requests through the same running Fax instance. Browser credentials, the device code, and the resulting Fax bearer have separate lifetimes. The flow uses the separate approval and redemption pattern described in the OAuth Device Authorization Grant. [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)

## Verification

```sh
npm test --prefix integrations/leeloo
```

The tests exercise the HTTP entry against a real SQLite Fax store and a stand-in authenticated Passport session. They also import the built, pinned upstream package and verify that its actual verifier refuses missing or malformed cookies. Successful real-session verification still needs a passkey-enrolled account and an appropriately configured Passport database. Device tests cover browser approval, one-time redemption, project scope, expiration, rate limits, and membership changes before redemption.

The integration imports the public verifier directly. Passport validates a random cookie against an unexpired server-side session and returns the account’s principal ID. Fax maps that ID to its own enrollment before issuing an audited, short-lived grant. [Pinned public exports](https://github.com/xirtus/leeloo-multipass/blob/ea9dcb2a9a2abd8cecac66ea23a6306b12ce1b09/src/index.ts#L9-L14) · [Pinned session verifier](https://github.com/xirtus/leeloo-multipass/blob/ea9dcb2a9a2abd8cecac66ea23a6306b12ce1b09/src/routes/accounts.ts#L44-L58)
