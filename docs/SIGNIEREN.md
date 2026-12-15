# Windows-Installer signieren

Ohne Signatur zeigt Windows beim Herunterladen und Starten des Installers Warnungen
(„Unbekannter Herausgeber“, „Der Computer wurde durch Windows geschützt“). Mit Signatur steht dort
der Firmenname und die Warnungen verschwinden, sobald der Installer etwas Vertrauen bei Microsoft
gesammelt hat.

## Gewählter Weg: Azure Artifact Signing (früher „Trusted Signing“)

- Microsofts eigener Signierdienst, Tarif **Basic: ca. 9,99 $ im Monat** (5.000 Signaturen),
  keine Hardware, kein USB-Token. Firmen in der EU sind zugelassen.
- Die Prüfung der Firma (Handelsregister o. Ä.) macht Microsoft selbst, sie dauert meist einige
  Werktage.
- Wichtig zu SmartScreen: Seit 2024 bekommt **keine** Signaturart mehr sofortiges Vertrauen, auch
  kein teures EV-Zertifikat. Die ersten Downloads einer neuen Version können also noch kurz gewarnt
  werden. Weil alle Versionen mit derselben Identität signiert werden, wächst das Vertrauen aber mit
  und die Warnung verschwindet schnell; der Herausgeber heißt sofort nicht mehr „Unbekannt“.

## Einmalige Einrichtung (macht der Inhaber)

1. **Azure-Konto anlegen** unter <https://azure.microsoft.com> (mit Firmen-E-Mail, Kreditkarte).
2. Im Azure-Portal nach **„Artifact Signing“** (bzw. „Trusted Signing“) suchen und ein
   **Signierkonto** anlegen: Region *West Europe*, Tarif *Basic*. Name z. B. `robotegg-signing`.
   Den angezeigten **Endpunkt** notieren (für West Europe `https://weu.codesigning.azure.net/`).
3. Im Signierkonto bei **Identity validations** eine neue Prüfung starten: Typ *Organization*,
   *Public Trust*, Firmendaten genau wie im Handelsregister. Auf die Freigabe warten.
4. Danach unter **Certificate profiles** ein Profil anlegen: Typ *Public Trust*, die freigegebene
   Identität auswählen. Name z. B. `sevdesk-erp`.
5. **App-Registrierung** für GitHub anlegen: *Microsoft Entra ID › App registrations › New
   registration* (Name z. B. `github-signing`). Dort unter *Certificates & secrets* ein
   **Client secret** erzeugen und den Wert sofort kopieren. Notieren: *Directory (tenant) ID*,
   *Application (client) ID*, Secret-Wert.
6. Im Signierkonto unter **Access control (IAM)** dieser App die Rolle
   **„Artifact Signing Certificate Profile Signer“** (bzw. „Trusted Signing Certificate Profile
   Signer“) geben.
7. In GitHub im Repository unter **Settings › Secrets and variables › Actions** eintragen:
   - Reiter *Secrets*: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`
   - Reiter *Variables*: `AZURE_SIGNING_ENDPOINT` (Endpunkt aus Schritt 2),
     `AZURE_SIGNING_ACCOUNT` (Name aus Schritt 2), `AZURE_SIGNING_PROFILE` (Name aus Schritt 4),
     `AZURE_SIGNING_PUBLISHER` (Firmenname genau so, wie er in der Identitätsprüfung steht)
8. Testen: *Actions › Windows-Installer › Run workflow*. Im Lauf steht dann „Signiere mit Azure
   Artifact Signing“, der Schritt „Signatur prüfen“ ist grün, und in den Eigenschaften der
   heruntergeladenen `.exe` gibt es den Reiter *Digitale Signaturen*.

Das Client secret läuft nach der gewählten Dauer (höchstens 2 Jahre) ab. Dann ein neues erzeugen
und `AZURE_CLIENT_SECRET` in GitHub ersetzen.

## Was der Workflow macht

- **Tag `v*` und „Run workflow“:** signiert, wenn alle sieben Werte hinterlegt sind; sonst
  unsigniert mit einer Warnung im Lauf.
- **Pull Requests:** immer unsigniert (spart Signaturen, Zugangsdaten bleiben aus PR-Läufen heraus).
- Signiert werden Installer, Programm und Deinstallationsprogramm; danach prüft der Workflow jede
  Signatur und bricht ab, wenn eine ungültig ist.
