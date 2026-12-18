Maestro flows for the phone client, run on an Android emulator against Expo Go and the demo server.

```
adb reverse tcp:4000 tcp:4000
adb reverse tcp:8081 tcp:8081
(backend) DEMO_ACCESS_TOKEN=demo-token-7431 npm run start:graphql-demo
(mobile)  EXPO_PUBLIC_GRAPHQL_URL=http://localhost:4000/graphql npx expo start
maestro test .maestro
```

`sign-in-rejected.yaml` types a wrong access token and expects the error line and no list. `sign-in-and-start-run.yaml` signs in with the demo value, opens a workflow, taps Start a run once, signs out and expects the sign-in screen again.
