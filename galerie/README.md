# Fotogalerie für Kunden

Seite: `https://jakb769.github.io/Haushalt/galerie/`

- **Fotograf** meldet sich mit E-Mail und Passwort an, legt Galerien an, lädt Fotos hoch und kopiert den Kundenlink.
- **Kunde** öffnet `…/galerie/?g=<geheimer Code>`, wählt Fotos mit ♡ aus, bewertet mit 1–5 Sternen, schreibt Wünsche dazu, lädt herunter und schickt die Auswahl ab.

Backend: eigenes Supabase-Projekt „Fotografie“ (`aziebljrutkglavifpyt`, Frankfurt), getrennt von der Haushalt-App.
Der erste Account, der sich registriert, wird automatisch Fotograf (Admin). Spätere Registrierungen bekommen keine Rechte.
Kunden lesen und bewerten nur über die Funktionen `client_gallery`, `client_rate`, `client_submit` mit dem geheimen Code.
Fotos liegen im Bucket `fotos` unter nicht erratbaren Pfaden.
