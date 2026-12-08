import { useCallback, useRef, useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useFocusEffect } from "@react-navigation/native";

import { getHousehold, leaveHousehold, updateHousehold } from "../db/database";
import {
  applyHouseholdShare,
  createHousehold,
  FALLBACK_MEMBER_NAME,
  loadHouseholdTasks,
} from "../db/selectors";
import { pickHouseholdShare, shareHousehold } from "../household";
import { useScreenPadding } from "../hooks/useScreenPadding";
import { syncAllReminders } from "../reminders";
import { refreshStatusNotification } from "../statusRefresh";
import { disableSync, enableSync, rotateSyncKey, syncChangedAnything, syncNow } from "../sync";
import { Palette, useTheme, useThemedStyles } from "../theme";
import { Household, Task } from "../types";
import { describeMerge, HouseholdShareFile } from "../utils/householdFormat";
import StorybookHeader from "../components/StorybookHeader";

export default function HouseholdScreen() {
  const styles = useThemedStyles(createStyles);
  const { palette } = useTheme();
  const { paddingTop, paddingBottom } = useScreenPadding();
  const [household, setHouseholdState] = useState<Household | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [householdName, setHouseholdName] = useState("");
  const [memberName, setMemberName] = useState("");
  const [busy, setBusy] = useState<"share" | "sync" | "network" | null>(null);
  const [endpointInput, setEndpointInput] = useState("");

  const load = useCallback(() => {
    const current = getHousehold();
    setHouseholdState(current);
    setTasks(loadHouseholdTasks());
    if (current?.syncEndpoint) setEndpointInput(current.syncEndpoint);
    // Only seeds the inputs when there's something to seed from, so a half-typed
    // name isn't wiped by coming back to the screen.
    if (current) {
      setHouseholdName(current.name);
      setMemberName(current.memberName);
    }
  }, []);

  /**
   * Writes the name fields, if they actually changed.
   *
   * Split out from saveNames because this also runs as the screen goes away,
   * where reloading state into a component that's leaving is pointless.
   */
  const persistNames = useCallback(() => {
    if (!household) return;
    const nextHousehold = householdName.trim() || household.name;
    const nextMember = memberName.trim() || household.memberName;
    if (nextHousehold === household.name && nextMember === household.memberName) return;
    updateHousehold({ name: nextHousehold, memberName: nextMember });
  }, [household, householdName, memberName]);

  /**
   * Latest persistNames, reachable from the unfocus cleanup below.
   *
   * The cleanup is created once per focus, so without this it would close over
   * the name state as it was when the screen was focused — i.e. before anything
   * was typed — and save nothing.
   */
  const persistNamesRef = useRef(persistNames);
  persistNamesRef.current = persistNames;

  useFocusEffect(
    useCallback(() => {
      load();
      // Names are also saved on blur, but blur doesn't always get to happen:
      // leaving with the back gesture or the hardware button tears the input
      // down first, and the edit was silently lost — the field then re-seeded
      // from the database on return, which read as the name refusing to stick.
      return () => persistNamesRef.current();
    }, [load])
  );

  const create = () => {
    const created = createHousehold(householdName, memberName);
    load();
    Alert.alert(
      `${created.name} created`,
      "Add shared tasks from the Tasks tab with \"Shared with household\" switched on, then send the list to whoever you live with."
    );
  };

  const saveNames = () => {
    persistNames();
    load();
  };

  const share = async () => {
    setBusy("share");
    const result = await shareHousehold();
    setBusy(null);
    if (!result.ok) Alert.alert("Couldn't send the list", result.error);
  };

  const sync = async () => {
    setBusy("sync");
    const result = await pickHouseholdShare();
    setBusy(null);

    if (result === null) return; // cancelled
    if (!result.ok) {
      Alert.alert("Can't use that file", result.error);
      return;
    }

    const joining = household === null;
    Alert.alert(
      joining ? "Join this household?" : "Sync this list?",
      joining
        ? `${result.summary}\n\nYou'll get their shared tasks, and anything any of you ticks off will count for all of you once you swap lists again.`
        : `${result.summary}\n\nTheir version of the shared tasks replaces yours, and their completions are added to what you already have. Your own tasks and reminders aren't touched.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: joining ? "Join" : "Sync", onPress: () => void applyShare(result.file) },
      ]
    );
  };

  const applyShare = async (file: HouseholdShareFile) => {
    setBusy("sync");
    const applied = applyHouseholdShare(file, memberName);
    if (!applied.ok) {
      setBusy(null);
      Alert.alert("Nothing synced", applied.error);
      return;
    }

    await refreshAfterMerge();

    setBusy(null);
    load();
    Alert.alert("Household synced", describeMerge(applied.outcome, applied.joined));
  };

  /**
   * The shared list just changed, so reminders for it and the ongoing readout are
   * both out of date. Shared by the file route and the network route, which have
   * exactly the same obligation after a merge.
   */
  const refreshAfterMerge = async () => {
    try {
      await syncAllReminders();
      await refreshStatusNotification();
    } catch (err) {
      console.warn("Resync after household merge failed:", err);
    }
  };

  const setUpSync = () => {
    const result = enableSync(endpointInput);
    if (!result.ok) {
      Alert.alert("Couldn't set sync up", result.error);
      return;
    }
    load();
    Alert.alert(
      "Sync is on",
      "This device will sync whenever you open the app. Send your list to everyone else in the household — the address and key travel inside the file, so nobody has to type them."
    );
  };

  const runSync = async () => {
    setBusy("network");
    const result = await syncNow();
    if (syncChangedAnything(result)) await refreshAfterMerge();
    setBusy(null);
    load();

    if (result.status === "not-configured") {
      Alert.alert("Sync isn't set up", "Add your sync address below first.");
      return;
    }
    if (result.status === "error") {
      Alert.alert("Couldn't sync", result.error);
      return;
    }

    // Warnings are shown rather than swallowed: the usual cause is one housemate's
    // snapshot being for a different household, which nobody can fix unseen.
    const detail = result.warnings.length > 0 ? `\n\n${result.warnings.join("\n")}` : "";

    // Reaching the server and finding nobody there is the one failure that looks
    // exactly like success. It happens when two people each set sync up on their
    // own phone: both generate their own key, so both sync happily to a place the
    // other one isn't. Saying it plainly is the only way anyone finds that out.
    const alone =
      result.pulled === 0
        ? "\n\nNobody else's list is on the server yet. If your housemates think they've set sync up too, they each made their own key — send them your list and opening it will put you all on the same one."
        : "";

    Alert.alert("Synced", `${describeMerge(result.outcome, false)}${detail}${alone}`);
  };

  const confirmRotateKey = () => {
    Alert.alert(
      "Make a new sync key?",
      "Use this if the old key got somewhere it shouldn't have. Everyone else stops syncing until you send them your list again with the new key in it.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "New key",
          style: "destructive",
          onPress: () => {
            const result = rotateSyncKey();
            if (!result.ok) {
              Alert.alert("Couldn't make a new key", result.error);
              return;
            }
            load();
            Alert.alert("New key made", "Send your list to everyone again to bring them back in.");
          },
        },
      ]
    );
  };

  const confirmDisableSync = () => {
    Alert.alert(
      "Turn sync off?",
      "This device stops syncing over the internet and its copy is removed from the server. Your tasks and history stay exactly as they are, and you can still share lists by file.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Turn off",
          style: "destructive",
          onPress: () => {
            setBusy("network");
            void disableSync().finally(() => {
              setBusy(null);
              load();
            });
          },
        },
      ]
    );
  };

  const confirmLeave = () => {
    if (!household) return;
    Alert.alert(
      `Leave ${household.name}?`,
      "Its shared tasks stay on this device as your own, with their history, and stop being shared. You won't send or receive updates for them again.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Leave",
          style: "destructive",
          onPress: () => {
            leaveHousehold();
            load();
          },
        },
      ]
    );
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[
        styles.content,
        { paddingTop, paddingBottom: paddingBottom + 20 },
      ]}
    >
      <StorybookHeader
        title="Household"
        subtitle="One list for the people you live with"
        fullBleed
      />

      <Text style={styles.sectionBody}>
        A household shares a task list. Everyone keeps their own spoons and their own
        day — shared chores just sit in it alongside your own tasks, and when one of
        you does the washing up it's done for all of you.
      </Text>

      {household === null ? (
        <>
          <Text style={styles.groupHeading}>Start one</Text>

          <Text style={styles.label}>Household name</Text>
          <TextInput
            style={styles.input}
            value={householdName}
            onChangeText={setHouseholdName}
            placeholder="e.g. Flat 3"
            placeholderTextColor={palette.textMuted}
          />

          <Text style={styles.label}>Your name</Text>
          <Text style={styles.hint}>
            How your housemates see who did what. First name is plenty.
          </Text>
          <TextInput
            style={styles.input}
            value={memberName}
            onChangeText={setMemberName}
            placeholder={FALLBACK_MEMBER_NAME}
            placeholderTextColor={palette.textMuted}
          />

          <Pressable style={styles.button} onPress={create}>
            <Text style={styles.buttonText}>Create a household</Text>
          </Pressable>

          <View style={styles.divider} />

          <Text style={styles.groupHeading}>Or join one</Text>
          <Text style={styles.sectionBody}>
            Ask someone in the household to send you their list from this screen, then
            open the file they send. Put your name in above first so your completions
            are labelled.
          </Text>
          <Pressable
            style={[styles.buttonSecondary, busy !== null && styles.buttonDisabled]}
            disabled={busy !== null}
            onPress={() => void sync()}
          >
            <Text style={styles.buttonSecondaryText}>
              {busy === "sync" ? "Working…" : "Open a household list"}
            </Text>
          </Pressable>
        </>
      ) : (
        <>
          <Text style={styles.groupHeading}>{household.name}</Text>
          <Text style={styles.sectionBody}>
            {tasks.length === 0
              ? "No shared tasks yet. Add one from the Tasks tab with \"Shared with household\" switched on."
              : `${tasks.length} shared task${tasks.length === 1 ? "" : "s"}. They show up in your day with the rest, and the Household filter on the Tasks tab shows just these.`}
          </Text>

          <Text style={styles.label}>Household name</Text>
          <TextInput
            style={styles.input}
            value={householdName}
            onChangeText={setHouseholdName}
            onBlur={saveNames}
            placeholderTextColor={palette.textMuted}
          />

          <Text style={styles.label}>Your name</Text>
          <TextInput
            style={styles.input}
            value={memberName}
            onChangeText={setMemberName}
            onBlur={saveNames}
            placeholder={FALLBACK_MEMBER_NAME}
            placeholderTextColor={palette.textMuted}
          />

          <View style={styles.divider} />

          <Text style={styles.groupHeading}>Keeping in step</Text>

          {household.syncEndpoint ? (
            <>
              <Text style={styles.sectionBody}>
                Syncing automatically whenever you open the app. Nothing arrives while
                the app is shut — Spoons has no push notifications — so the list is up
                to date from the moment you look at it, not before.
              </Text>

              <Pressable
                style={[styles.button, busy !== null && styles.buttonDisabled]}
                disabled={busy !== null}
                onPress={() => void runSync()}
              >
                <Text style={styles.buttonText}>
                  {busy === "network" ? "Syncing…" : "Sync now"}
                </Text>
              </Pressable>

              <Text style={styles.hint}>{household.syncEndpoint}</Text>

              <Pressable
                style={[styles.buttonSecondary, busy !== null && styles.buttonDisabled]}
                disabled={busy !== null}
                onPress={confirmRotateKey}
              >
                <Text style={styles.buttonSecondaryText}>Make a new sync key</Text>
              </Pressable>

              <Pressable
                style={[styles.buttonSecondary, busy !== null && styles.buttonDisabled]}
                disabled={busy !== null}
                onPress={confirmDisableSync}
              >
                <Text style={styles.buttonSecondaryText}>Turn sync off</Text>
              </Pressable>

              <View style={styles.divider} />

              <Text style={styles.groupHeading}>Or share a file</Text>
              <Text style={styles.sectionBody}>
                Still here, and still how someone joins: the sync address and key travel
                inside the file, so whoever opens it is set up without typing either.
              </Text>
            </>
          ) : (
            <>
              <Text style={styles.sectionBody}>
                Sharing goes through files: send your list after you change or finish
                something, and open theirs to pick up what they've done.
              </Text>

              <Text style={styles.label}>Sync address (optional)</Text>
              <Text style={styles.hint}>
                If you've set up a sync worker, paste its address here and the list keeps
                itself in step whenever you open the app. See server/README.md in the
                project for the four commands that set one up. Leave this empty to keep
                sharing by file.
              </Text>
              <TextInput
                style={styles.input}
                value={endpointInput}
                onChangeText={setEndpointInput}
                placeholder="https://spoons-sync.example.workers.dev"
                placeholderTextColor={palette.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
              />
              <Pressable
                style={[styles.buttonSecondary, busy !== null && styles.buttonDisabled]}
                disabled={busy !== null || endpointInput.trim().length === 0}
                onPress={setUpSync}
              >
                <Text style={styles.buttonSecondaryText}>Set up sync</Text>
              </Pressable>

              <View style={styles.divider} />
            </>
          )}

          <Pressable
            style={[styles.button, busy !== null && styles.buttonDisabled]}
            disabled={busy !== null}
            onPress={() => void share()}
          >
            <Text style={styles.buttonText}>
              {busy === "share" ? "Preparing…" : "Send my list"}
            </Text>
          </Pressable>

          <Pressable
            style={[styles.buttonSecondary, busy !== null && styles.buttonDisabled]}
            disabled={busy !== null}
            onPress={() => void sync()}
          >
            <Text style={styles.buttonSecondaryText}>
              {busy === "sync" ? "Working…" : "Open a housemate's list"}
            </Text>
          </Pressable>

          <Text style={styles.caution}>
            Opening a housemate's list takes their version of the shared tasks. Your own
            tasks, reminders and spoon budget are never touched.
            {household.syncEndpoint
              ? " While sync is on, the file you send also carries the sync key — anyone who gets hold of it can read and change the household's list, so send it the way you'd send a password."
              : ""}
          </Text>

          <View style={styles.divider} />

          <Pressable style={styles.leaveButton} onPress={confirmLeave}>
            <Text style={styles.leaveButtonText}>Leave household</Text>
          </Pressable>
        </>
      )}
    </ScrollView>
  );
}

const createStyles = (palette: Palette) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: palette.background },
    content: { paddingHorizontal: 20 },
    groupHeading: {
      fontSize: 12,
      fontWeight: "700",
      letterSpacing: 0.8,
      textTransform: "uppercase",
      color: palette.highlight,
      marginBottom: 14,
    },
    label: { fontSize: 14, color: palette.textSecondary, marginTop: 16, marginBottom: 6 },
    hint: { fontSize: 13, color: palette.textMuted, lineHeight: 19, marginBottom: 8 },
    sectionBody: { fontSize: 14, color: palette.textMuted, lineHeight: 20, marginBottom: 20 },
    input: {
      borderWidth: 1,
      borderColor: palette.border,
      borderRadius: 10,
      paddingHorizontal: 14,
      paddingVertical: 10,
      fontSize: 16,
      backgroundColor: palette.surface,
      color: palette.textPrimary,
    },
    button: {
      marginTop: 20,
      backgroundColor: palette.accent,
      borderRadius: 14,
      paddingVertical: 16,
      alignItems: "center",
    },
    buttonText: { color: palette.onAccent, fontWeight: "600", fontSize: 16 },
    buttonSecondary: {
      marginTop: 12,
      borderRadius: 14,
      paddingVertical: 16,
      alignItems: "center",
      borderWidth: 1,
      borderColor: palette.border,
      backgroundColor: palette.surface,
    },
    buttonSecondaryText: { color: palette.textPrimary, fontWeight: "600", fontSize: 16 },
    buttonDisabled: { opacity: 0.5 },
    caution: { fontSize: 12, color: palette.textMuted, marginTop: 16, lineHeight: 18 },
    leaveButton: { paddingVertical: 16, alignItems: "center" },
    leaveButtonText: { color: palette.danger, fontWeight: "600", fontSize: 15 },
    divider: { height: 1, backgroundColor: palette.borderSubtle, marginVertical: 24 },
  });
