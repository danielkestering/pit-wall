# Pit Wall (iPhone app)

A phone version of the F1 Telemetry dashboard. It is a static web app: no Python, no server and no F1 TV sign-in.
Add it to the iPhone Home Screen and it opens full screen like a native app.

## Data sources
- **OpenF1** (`api.openf1.org`, free, 2023 onward): sessions, results, laps, car telemetry, track position,
  tyre stints, pit stops, positions, weather and race control. Data appears shortly after each session ends.
- **Jolpica** (`api.jolpi.ca`, successor to Ergast): championship standings.

Finished sessions are cached on the phone, so pages you have opened load again offline.

## Screens
| Tab | Desktop page it replaces |
|---|---|
| Results | Session Results (race, sprint, qualifying Q1–Q3, practice) |
| Pace | Lap Times (lap chart, pace-consistency box plot, pace statistics, fastest lap per driver with tyre and sectors) |
| Telemetry | Telemetry Comparison + Track Map (speed, throttle, brake, gear, RPM, delta; map coloured by speed/gear/throttle) |
| Strategy | Tyre Strategy + Race Position + pit stops |
| Race info | Weather & Race Control |
| Standings | Season Standings |

## Run locally
```
python -m http.server 8610
```
Open http://localhost:8610.

## Install on iPhone
The app is published by GitHub Pages on every push to `main` (see `.github/workflows/pages.yml`):
https://danielkestering.github.io/pit-wall/

Open that link in Safari, tap **Share → Add to Home Screen**.

The desktop Streamlit version lives in the `f1-telemetry` repository.
