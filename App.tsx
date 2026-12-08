import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { StatusBar } from "expo-status-bar";
import * as Notifications from "expo-notifications";
import { NavigationContainer } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { completeTask, initDatabase } from "./src/db/database";
import { todayDateString } from "./src/db/logic";
import {
  COMPLETE_ACTION_ID,
  requestNotificationPermissions,
  setupNotifications,
} from "./src/notifications";
import { syncAllReminders, syncRemindersForTask } from "./src/reminders";
import { refreshStatusNotification } from "./src/statusRefresh";
import { isSyncConfigured, syncChangedAnything, syncNow } from "./src/sync";
import {
  setupStatusNotification,
  STATUS_COMPLETE_ACTION_ID,
} from "./src/statusNotification";
import HomeScreen from "./src/screens/HomeScreen";
import TaskFormScreen from "./src/screens/TaskFormScreen";
import StatsScreen from "./src/screens/StatsScreen";
import SettingsScreen from "./src/screens/SettingsScreen";
import HouseholdScreen from "./src/screens/HouseholdScreen";
import { ThemeProvider, useTheme } from "./src/theme";

const Stack = createNativeStackNavigator();

export default function App() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    initDatabase();
    setReady(true);
  }, []);

  useEffect(() => {
    if (!ready) return;
    (async () => {
      try {
        await setupNotifications();
        await setupStatusNotification();
        const granted = await requestNotificationPermissions();
        if (granted) {
          await syncAllReminders();
          await refreshStatusNotification();
        }
      } catch (err) {
        console.warn("Notification setup failed:", err);
      }
    })();
  }, [ready]);

  useNotificationActions(ready);
  useForegroundSync(ready);

  if (!ready) return null;

  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <ThemedNavigation />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

/**
 * Separate component so it sits inside ThemeProvider and can colour the navigator
 * and status bar — otherwise a white flash shows between screens in dark mode.
 */
function ThemedNavigation() {
  const { palette, isDark } = useTheme();

  return (
    <NavigationContainer>
      <Stack.Navigator
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: palette.background },
        }}
      >
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen name="Tasks" component={HomeScreen} />
        <Stack.Screen name="Stats" component={StatsScreen} />
        <Stack.Screen name="Settings" component={SettingsScreen} />
        <Stack.Screen name="Household" component={HouseholdScreen} />
        <Stack.Screen
          name="TaskForm"
          component={TaskFormScreen}
          options={{ presentation: "modal" }}
        />
      </Stack.Navigator>
      <StatusBar style={isDark ? "light" : "dark"} />
    </NavigationContainer>
  );
}

/**
 * Syncs the household list when the app opens and whenever it comes back to the
 * foreground.
 *
 * This is the whole freshness story, by choice: no polling while open, and
 * nothing at all while the app is closed — that would need FCM and Play
 * Services, which AGENTS.md rules out. So the promise is "current whenever
 * either of you opens the app", not "current within seconds".
 *
 * Failures are swallowed to a console warning. Being offline is the ordinary
 * case, not an error worth interrupting someone's morning check-in over, and the
 * next foreground simply tries again.
 */
function useForegroundSync(ready: boolean) {
  // A sync takes a moment, and backgrounding and returning during one would
  // otherwise start a second round that merges the same snapshots concurrently.
  const running = useRef(false);

  useEffect(() => {
    if (!ready) return;

    const run = async () => {
      if (running.current || !isSyncConfigured()) return;
      running.current = true;
      try {
        const result = await syncNow();
        if (result.status === "error") {
          console.warn("Household sync failed:", result.error);
          return;
        }
        // Reminders cover shared tasks too, and the ongoing readout counts them,
        // so both are stale the moment a merge changes the list.
        if (syncChangedAnything(result)) {
          await syncAllReminders();
          await refreshStatusNotification();
        }
      } catch (err) {
        console.warn("Household sync failed:", err);
      } finally {
        running.current = false;
      }
    };

    void run();

    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void run();
    });
    return () => subscription.remove();
  }, [ready]);
}

/**
 * Applies the "Mark done" button on a reminder.
 *
 * useLastNotificationResponse rather than an event listener, because it also
 * reports the response that launched the app from cold — which is the common case
 * here, since the action foregrounds the app.
 */
function useNotificationActions(ready: boolean) {
  const response = Notifications.useLastNotificationResponse();
  // The hook keeps returning the same response, so completions must not be re-run
  // on every render.
  const handled = useRef<string | null>(null);

  useEffect(() => {
    if (!ready || !response) return;

    const request = response.notification.request;
    const key = `${request.identifier}:${response.actionIdentifier}`;
    if (handled.current === key) return;
    handled.current = key;

    const data = request.content.data as
      | { taskId?: unknown; date?: unknown; statusTaskId?: unknown }
      | null;

    if (response.actionIdentifier === STATUS_COMPLETE_ACTION_ID) {
      // The ongoing readout always refers to today, unlike a reminder that may have
      // been sitting since yesterday.
      if (typeof data?.statusTaskId !== "number") return;
      completeTask(data.statusTaskId, todayDateString());
      void syncRemindersForTask(data.statusTaskId);
      void refreshStatusNotification();
      return;
    }

    if (response.actionIdentifier !== COMPLETE_ACTION_ID) return;
    if (typeof data?.taskId !== "number" || typeof data?.date !== "string") return;

    // Completes the day the reminder was *for*, which may not be today if the
    // notification sat unattended.
    completeTask(data.taskId, data.date);
    void syncRemindersForTask(data.taskId);
    void refreshStatusNotification();
  }, [ready, response]);
}
