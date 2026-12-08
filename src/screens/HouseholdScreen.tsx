import { useCallback, useState } from "react";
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
  const [busy, setBusy] = useState<"share" | "sync" | null>(null);

  const load = useCallback(() => {
    const current = getHousehold();
    setHouseholdState(current);
    setTasks(loadHouseholdTasks());
    // Only seeds the inputs when there's something to seed from, so a half-typed
    // name isn't wiped by coming back to the screen.
    if (current) {
      setHouseholdName(current.name);
      setMemberName(current.memberName);
    }
  }, []);

  useFocusEffect(load);

  const create = () => {
    const created = createHousehold(householdName, memberName);
    load();
    Alert.alert(
      `${created.name} created`,
      "Add shared tasks from the Tasks tab with \"Shared with household\" switched on, then send the list to whoever you live with."
    );
  };

  const saveNames = () => {
    if (!household) return;
    updateHousehold({
      name: householdName.trim() || household.name,
      memberName: memberName.trim() || household.memberName,
    });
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

    // The shared list just changed, so reminders for it and the ongoing readout
    // are both out of date.
    try {
      await syncAllReminders();
      await refreshStatusNotification();
    } catch (err) {
      console.warn("Resync after household merge failed:", err);
    }

    setBusy(null);
    load();
    Alert.alert("Household synced", describeMerge(applied.outcome, applied.joined));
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
          <Text style={styles.sectionBody}>
            Spoons has no account and no server, so sharing goes through files rather
            than happening by itself. Send your list after you change or finish
            something, and open theirs to pick up what they've done.
          </Text>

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
