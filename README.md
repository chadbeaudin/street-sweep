# StreetSweep

**Live app:** [streetsweep.fly.dev](https://streetsweep.fly.dev)

**StreetSweep** helps cyclists and runners explore new areas they have not previously ridden.  Connect your Strava account to import all your rides which will be displayed on a single map to highlight areas you have not previously ridden.  StreetSweep  will then help you generate optimized routes, previously untraveled by you, with minimal backtracking.  For the nerds out there, StreetSweep effectively solves the `Chinese Postman Problem` for custom bounding boxes.  

## Features

- **Interactive Map**: Select your target area visually using a dynamic map interface (Leaflet).
- **Optimized Routing**: Uses the **Chinese Postman Algorithm** to calculate the most efficient path to cover all streets.
- **Elevation Profiles**: 3D elevation data for every route.
- **GPX Export**: Download the generated route as a GPX file to use with Garmin, Wahoo, or other GPS devices.
- **Stack**: Built with Next.js 14, TypeScript, and TailwindCSS for a fast, responsive user experience.

## Getting Started

### Prerequisites

- Node.js 18+ installed on your machine.

### Installation

1.  Clone the repository:
    ```bash
    git clone https://github.com/chadbeaudin/street-sweep.git
    cd street-sweep
    ```

2.  Install dependencies:
    ```bash
    npm install
    ```

### Running Locally

Start the development server:

```bash
npm run dev
```

Open [http://localhost:3888](http://localhost:3888) in your browser.

1.  **Move the map** to center on the neighborhood you want to sweep.
2.  Click **Generate Route**.
3.  Wait for the graph processing to complete.
4.  View the route on the map and click **Download GPX** to save it.

```bash
npm run build
npm start
```

## Android App

`android/` is a thin Kotlin shell that loads the deployed site in a WebView, so UI and routing changes ship with the web app. Native code only covers what a WebView can't: Strava sign-in (Chrome Custom Tab plus a one-time handoff via `/mobile-auth` and `/api/auth/mobile/*`), GPS permission, file import, and FIT/GPX export (saved to Downloads and offered to the share sheet).

Requires JDK 17+ and the Android SDK (`sdk.dir` in `android/local.properties` or `ANDROID_HOME`).

```bash
cd android
./gradlew testDebugUnitTest assembleDebug
```

The debug APK lands in `android/app/build/outputs/apk/debug/`. Every main build that touches the app also publishes it to the [`android-latest` release](https://github.com/chadbeaudin/street-sweep/releases/tag/android-latest), signed with the key in the `ANDROID_DEBUG_KEYSTORE_BASE64` secret so new builds install as updates. To test against a local server, build with `-PstreetsweepBaseUrl=http://localhost:3888` and run `adb reverse tcp:3888 tcp:3888`. Release builds are signed when `android/keystore.properties` exists (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`).

## iOS App

`ios/` is the same kind of shell for iPhone and iPad (iOS 17.4+), written in Swift. Strava sign-in uses the system sign-in sheet and the same `/mobile-auth` handoff, exports open the share sheet, and the site's offline mode works inside the app.

Requires Xcode 27 or later. Open `ios/StreetSweep.xcodeproj` and press Run, or test from the command line:

```bash
cd ios
xcodebuild test -scheme StreetSweep -destination 'platform=iOS Simulator,name=iPhone 17'
```

To test against a local server, add `STREETSWEEP_BASE_URL=http://localhost:3888` to the `xcodebuild` command; the simulator shares the Mac's localhost. To run on your own iPhone, pick your team under Signing & Capabilities. Unlike the Android APK, iOS builds can't be installed from a GitHub release.

## Elevation Data

StreetSweep uses a multi-provider fallback system to ensure reliable elevation data fetching:

- **Primary: Open Topo Data** - Preferred for its accuracy and robust handling of point queries using various datasets (SRTM, NED).
- **Secondary: Open-Meteo** - Acts as a high-capacity fallback. It is optimized with large-batch processing (up to 500 points per request) to minimize API overhead and avoid rate limits.

The system automatically switches providers if the primary is down or rate-limited, ensuring that your route always has accurate altitude information.

## Tech Stack

- **Frontend**: [Next.js](https://nextjs.org/) (App Router), [React](https://react.dev/), [TailwindCSS](https://tailwindcss.com/)
- **Maps**: [React Leaflet](https://react-leaflet.js.org/), [OpenStreetMap](https://www.openstreetmap.org/)
- **Data Source**: [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) (OSM Data)
- **Elevation**: [Open Topo Data](https://www.opentopodata.org/), [Open-Meteo](https://open-meteo.com/)
- **Graph Processing**:
    - `ngraph.graph` for graph data structure.
    - `ngraph.path` for shortest path calculations (A*).
    - Custom implementation of the Chinese Postman Problem (odd-degree node matching + Eulerian trail).

## License

This project is open source.
