# Legal pages

Mamarmiton is a public French website with user accounts, so it needs:

| File | What it is | Served at |
|---|---|---|
| `server/mamarmiton_server/web/legal/mentions-legales.html` | Legal notice required by the LCEN, art. 1-1: editor, publication director, host, how to report illegal content. | `/mentions-legales` |
| `server/mamarmiton_server/web/legal/confidentialite.html` | Privacy policy (GDPR art. 13), including the "cookies et stockage" section. No cookie banner is needed: nothing needs consent. | `/confidentialite` |
| `server/mamarmiton_server/web/legal/cgu.html` | Terms of use: the contract users accept at sign-up (licence on content, moderation, liability, DSA contact points). | `/cgu` |
| `server/mamarmiton_server/web/legal/legal.css` | Shared style. The pages have no scripts and no inline styles, because of the strict CSP. | `/app/legal/legal.css` |
| `docs/legal/registre-des-traitements.md` | Internal GDPR art. 30 record of processing. Not published. Keep it current and log any data breach in it. | not served |

## Placeholders

The server replaces these at serve time (HTML-escaped). Set them in the NAS `.env`, never in git: the repository is public, and these are the editor's personal details.

| Placeholder | Meaning |
|---|---|
| `__LEGAL_NAME__` | Editor's full name. They are also the publication director and the host. |
| `__LEGAL_ADDRESS__` | Postal address (the host's address: the home where the NAS is). |
| `__LEGAL_PHONE__` | Phone number. |
| `__LEGAL_EMAIL__` | Contact e-mail for users, GDPR requests, illegal-content notices and authorities (DSA art. 11/12). It must be read. |
| `__SITE_URL__` | Public URL, e.g. `https://mamarmiton.duckdns.org:51820`. |
| `__TERMS_VERSION__`, `__TERMS_DATE__` | Version and date in force of the CGU and the privacy policy. |

An unset value shows as "[à compléter]". Do not open the site to new people while any value still shows that.

## Changing the texts

- **Typos or clarifications** that change nobody's rights: edit the file and redeploy. Keep the same version.
- **Material changes** need a new terms version. These include:
  - new data collected, a new purpose, a new recipient or a processor;
  - a longer retention period;
  - a new licence on content;
  - new moderation rules or liability terms;
  - anything paid.

  To make one:
  1. Announce it in the app **at least 15 days** before it takes effect. The texts promise this.
  2. Bump the terms version and date.
  3. Users are then asked to accept again on their next visit. Anyone who refuses can export their data and delete their account.
- Stopping the service needs **30 days'** notice in the app, unless there is an emergency.
- Update the register whenever a feature touches personal data. Also update the tables in `confidentialite.html` (data table, browser-storage table) when localStorage keys, tables or retention periods change.

## Open questions for a lawyer (or a free legal clinic, e.g. a "point-justice" or a law faculty's legal clinic)

1. **Anonymity is impossible while self-hosted.** LCEN art. 1-1 II lets a non-professional editor publish only the host's details, but that assumes a third-party host who knows the editor's identity. Here the editor is the host, so the pages publish the editor's name, home address and phone. The ways out are:
   - move to a hosting provider (Phase 2 of the ROADMAP). The pages could then show only that provider's details, with "éditeur non professionnel".
   - ask a lawyer whether a professional domiciliation address is acceptable.
2. **Does the DSA apply?** It covers "information society services normally provided for remuneration". A free, non-economic personal service may fall outside it. The texts follow DSA articles 11, 12, 14, 16, 17 and 18 anyway, as the safe choice.
3. **Do the liability limits hold?** The CGU's liability limits (service "en l'état", no liability for downtime or data loss) may be checked against Code civil art. 1170 and 1171 (significant imbalance in adhesion contracts). The consumer-code rules on unfair terms (L212-1) target professionals, and whether they apply to a non-professional provider is unsettled.
4. **Caddy logs.** Check that Caddy's access log does not record the `Authorization` header (the bearer token) in the deployed version. The privacy policy only lists IP, date and time, path, status and user agent.
5. **New CNIL guidance not read.** The CNIL's consolidated cookie and tracker recommendation (January 2026), and any result of its 2025 consultation on logging, were not read. Check that the audience-measurement exemption conditions are unchanged.
6. **Age 15 is a consent rule.** The legal basis here is the contract, and a minor's capacity to contract is a civil-law question. "15 years or parental agreement" is the cautious choice.
