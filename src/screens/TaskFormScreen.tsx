import { useEffect, useState } from "react";
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  Pressable,
  ScrollView,
  Switch,
  Platform,
  Alert,
} from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import { useNavigation, useRoute } from "@react-navigation/native";
import {
  createTask,
  deleteTask,
  getHousehold,
  getTaskById,
  updateTask,
} from "../db/database";
import { cancelTaskReminders, requestNotificationPermissions } from "../notifications";
import { syncRemindersForTask } from "../reminders";
import { useScreenPadding } from "../hooks/useScreenPadding";
import { Palette, useTheme, useThemedStyles } from "../theme";
import { DayOfWeek, ScheduleType, TimeOfDay } from "../types";
import { timeStringToDate, dateToTimeString, formatTimeLabel } from "../utils/time";

const TIME_OPTIONS: TimeOfDay[] = ["anytime", "morning", "afternoon", "evening"];
const SCHEDULE_OPTIONS: { value: ScheduleType; label: string }[] = [
  { value: "daily", label: "Every day" },
  { value: "interval", label: "Every N days" },
  { value: "weekdays", label: "Certain days" },
  { value: "once", label: "One-off" },
];
const SCHEDULE_HINTS: Record<ScheduleType, string> = {
  daily: "Due every day. Best for the non-negotiables.",
  interval:
    "Counts from the last time you did it, not the calendar. Skip a day and it stays due — and the longer it waits, the higher it sorts and the more likely it is to win a slot when energy is short.",
  weekdays: "Fixed days of the week. Good for things pinned to the calendar, like therapy homework.",
  once: "Stays on your list every day until you finish it, then disappears.",
};
/**
 * A starting set, not a limit — the field accepts anything typed into it. Chosen
 * to cover the common ground of self-care: washing, food, medication, movement,
 * rest, admin.
 */
const ICON_CHOICES = [
  "🚿", "🛁", "🪥", "🧴", "🍽️", "🥣", "☕", "💧",
  "💊", "🩺", "🌿", "🚶", "🧘", "🛏️", "😴", "📖",
  "🧺", "🧹", "📞", "✉️", "🌱", "🎧", "✏️", "🐾",
];

const DAY_LABELS: { label: string; value: DayOfWeek }[] = [
  { label: "Sun", value: 0 },
  { label: "Mon", value: 1 },
  { label: "Tue", value: 2 },
  { label: "Wed", value: 3 },
  { label: "Thu", value: 4 },
  { label: "Fri", value: 5 },
  { label: "Sat", value: 6 },
];

export default function TaskFormScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const styles = useThemedStyles(createStyles);
  const { palette } = useTheme();
  const { paddingTop, paddingBottom } = useScreenPadding();
  const taskId: number | undefined = route.params?.taskId;
  const isEditing = taskId !== undefined;

  const [name, setName] = useState("");
  const [energyCost, setEnergyCost] = useState("2");
  const [category, setCategory] = useState("general");
  const [timeOfDay, setTimeOfDay] = useState<TimeOfDay>("anytime");
  const [selectedDays, setSelectedDays] = useState<DayOfWeek[]>([]);
  const [scheduleType, setScheduleType] = useState<ScheduleType>("daily");
  const [intervalDays, setIntervalDays] = useState("2");
  const [isEssential, setIsEssential] = useState(false);
  const [icon, setIcon] = useState<string | null>(null);
  const [isRestorative, setIsRestorative] = useState(false);
  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [reminderTime, setReminderTime] = useState("09:00");
  const [showTimePicker, setShowTimePicker] = useState(false);
  /** Read once: membership can't change while this modal is open. */
  const [household] = useState(getHousehold);
  const [isShared, setIsShared] = useState(false);

  useEffect(() => {
    if (!isEditing) return;
    const task = getTaskById(taskId);
    if (!task) return;
    setName(task.name);
    setEnergyCost(String(task.energyCost));
    setCategory(task.category);
    setTimeOfDay(task.timeOfDay);
    setSelectedDays(task.daysOfWeek);
    setScheduleType(task.scheduleType);
    setIntervalDays(String(task.intervalDays ?? 2));
    setIsEssential(task.isEssential);
    setIcon(task.icon);
    // Stored as a negative cost; the form works in magnitude plus a direction.
    setIsRestorative(task.energyCost < 0);
    setEnergyCost(String(Math.abs(task.energyCost)));
    setReminderEnabled(task.reminderEnabled);
    setReminderTime(task.reminderTime ?? "09:00");
    setIsShared(task.householdId !== null);
  }, [isEditing, taskId]);

  const toggleDay = (day: DayOfWeek) => {
    setSelectedDays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]
    );
  };

  const toggleReminder = async (value: boolean) => {
    if (value) {
      const granted = await requestNotificationPermissions();
      if (!granted) return;
    }
    setReminderEnabled(value);
  };

  const save = async () => {
    if (!name.trim()) {
      Alert.alert("Name needed", "Give the task a name before saving.");
      return;
    }

    const magnitude = parseInt(energyCost, 10);
    if (Number.isNaN(magnitude) || magnitude < 0) {
      Alert.alert(
        "Invalid energy cost",
        isRestorative
          ? "Spoons given back must be a non-negative number."
          : "Energy cost must be a non-negative number."
      );
      return;
    }
    const cost = isRestorative ? -magnitude : magnitude;

    const interval = parseInt(intervalDays, 10);
    if (scheduleType === "interval" && (Number.isNaN(interval) || interval < 1)) {
      Alert.alert("Invalid interval", "Days between must be a positive whole number.");
      return;
    }

    const payload = {
      name: name.trim(),
      energyCost: cost,
      category: category.trim() || "general",
      timeOfDay,
      scheduleType,
      // Fields belonging to other schedule types aren't persisted as stale state.
      daysOfWeek: scheduleType === "weekdays" ? selectedDays : [],
      intervalDays: scheduleType === "interval" ? interval : null,
      isEssential,
      icon,
      reminderEnabled,
      reminderTime: reminderEnabled ? reminderTime : null,
      // Only ever this device's own household, so a task can't be shared with one
      // it isn't in — and the switch isn't even rendered without a household.
      householdId: isShared && household ? household.id : null,
    };

    const id = isEditing ? taskId : createTask(payload);
    if (isEditing) {
      updateTask(taskId, payload);
    }

    // Reads the task back from the database rather than scheduling from the form's
    // payload, so reminders account for days already completed.
    await syncRemindersForTask(id);

    navigation.goBack();
  };

  const confirmDelete = () => {
    if (taskId === undefined) return;
    Alert.alert("Delete task?", `"${name}" will be permanently removed.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          await cancelTaskReminders(taskId);
          deleteTask(taskId);
          navigation.goBack();
        },
      },
    ]);
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ padding: 20, paddingTop, paddingBottom: paddingBottom + 20 }}
    >
      <Text style={styles.title}>{isEditing ? "Edit self-care task" : "New self-care task"}</Text>

      <Text style={styles.label}>Icon</Text>
      <Text style={styles.hint}>Optional. Makes the row easier to spot at a glance.</Text>
      <View style={styles.iconGrid}>
        <Pressable
          style={[styles.iconChoice, icon === null && styles.iconChoiceSelected]}
          onPress={() => setIcon(null)}
          accessibilityRole="button"
          accessibilityLabel="No icon"
          accessibilityState={{ selected: icon === null }}
        >
          <Text style={styles.iconNone}>none</Text>
        </Pressable>
        {ICON_CHOICES.map((choice) => (
          <Pressable
            key={choice}
            style={[styles.iconChoice, icon === choice && styles.iconChoiceSelected]}
            onPress={() => setIcon(choice)}
            accessibilityRole="button"
            accessibilityLabel={`Icon ${choice}`}
            accessibilityState={{ selected: icon === choice }}
          >
            <Text style={styles.iconGlyph}>{choice}</Text>
          </Pressable>
        ))}
      </View>

      <Text style={styles.label}>Name</Text>
      <TextInput
        style={styles.input}
        value={name}
        onChangeText={setName}
        placeholder="e.g. 10 min walk"
        placeholderTextColor={palette.textMuted}
      />

      <Text style={styles.label}>{isRestorative ? "Spoons given back" : "Energy cost"}</Text>
      <TextInput
        style={styles.input}
        value={energyCost}
        onChangeText={setEnergyCost}
        keyboardType="number-pad"
        placeholder="e.g. 3"
        placeholderTextColor={palette.textMuted}
      />

      <View style={styles.reminderRow}>
        <Text style={styles.label}>Gives energy back</Text>
        <Switch
          value={isRestorative}
          onValueChange={setIsRestorative}
          trackColor={{ false: palette.spoonEmpty, true: palette.highlight }}
          thumbColor={palette.surface}
        />
      </View>
      {isRestorative && (
        <Text style={styles.hint}>
          Rest, food, meds, lying down — things that top you up rather than draining
          you. These stay available even once you're over budget.
        </Text>
      )}

      <View style={styles.reminderRow}>
        <Text style={styles.label}>Essential</Text>
        <Switch
          value={isEssential}
          onValueChange={setIsEssential}
          trackColor={{ false: palette.spoonEmpty, true: palette.highlight }}
          thumbColor={palette.surface}
        />
      </View>
      {isEssential && (
        <Text style={styles.hint}>
          Always gets a spoon first, however long other things have been waiting.
        </Text>
      )}

      {household && (
        <>
          <View style={styles.reminderRow}>
            <Text style={styles.label}>Shared with household</Text>
            <Switch
              value={isShared}
              onValueChange={setIsShared}
              trackColor={{ false: palette.spoonEmpty, true: palette.highlight }}
              thumbColor={palette.surface}
            />
          </View>
          <Text style={styles.hint}>
            {isShared
              ? `Everyone in ${household.name} has this on their list, and whoever gets to it marks it done for all of you. Reminders stay yours alone.`
              : `Put it on ${household.name}'s shared list instead of only your own.`}
          </Text>
        </>
      )}

      <Text style={styles.label}>Category</Text>
      <TextInput
        style={styles.input}
        value={category}
        onChangeText={setCategory}
        placeholder="e.g. movement, rest, social"
        placeholderTextColor={palette.textMuted}
      />

      <Text style={styles.label}>Preferred time of day</Text>
      <View style={styles.chipRow}>
        {TIME_OPTIONS.map((option) => (
          <Pressable
            key={option}
            style={[styles.chip, timeOfDay === option && styles.chipSelected]}
            onPress={() => setTimeOfDay(option)}
          >
            <Text style={[styles.chipText, timeOfDay === option && styles.chipTextSelected]}>
              {option}
            </Text>
          </Pressable>
        ))}
      </View>

      <Text style={styles.label}>How often</Text>
      <View style={styles.chipRow}>
        {SCHEDULE_OPTIONS.map((option) => (
          <Pressable
            key={option.value}
            style={[styles.chip, scheduleType === option.value && styles.chipSelected]}
            onPress={() => setScheduleType(option.value)}
          >
            <Text
              style={[
                styles.chipText,
                scheduleType === option.value && styles.chipTextSelected,
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        ))}
      </View>
      <Text style={styles.hint}>{SCHEDULE_HINTS[scheduleType]}</Text>

      {scheduleType === "interval" && (
        <>
          <Text style={styles.label}>Days between</Text>
          <TextInput
            style={styles.input}
            value={intervalDays}
            onChangeText={setIntervalDays}
            keyboardType="number-pad"
            placeholder="e.g. 2"
            placeholderTextColor={palette.textMuted}
          />
        </>
      )}

      {scheduleType === "weekdays" && (
        <>
          <Text style={styles.label}>Days (leave blank for every day)</Text>
          <View style={styles.chipRow}>
            {DAY_LABELS.map(({ label, value }) => (
              <Pressable
                key={value}
                style={[styles.chip, selectedDays.includes(value) && styles.chipSelected]}
                onPress={() => toggleDay(value)}
              >
                <Text
                  style={[
                    styles.chipText,
                    selectedDays.includes(value) && styles.chipTextSelected,
                  ]}
                >
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
        </>
      )}

      <View style={styles.reminderRow}>
        <Text style={styles.label}>Remind me</Text>
        <Switch
          value={reminderEnabled}
          onValueChange={toggleReminder}
          trackColor={{ false: palette.spoonEmpty, true: palette.highlight }}
          thumbColor={palette.surface}
        />
      </View>

      {reminderEnabled && (
        <>
          <Pressable style={styles.timeButton} onPress={() => setShowTimePicker(true)}>
            <Text style={styles.timeButtonText}>{formatTimeLabel(reminderTime)}</Text>
          </Pressable>
          {showTimePicker && (
            <DateTimePicker
              value={timeStringToDate(reminderTime)}
              mode="time"
              is24Hour={false}
              onChange={(event, selectedDate) => {
                setShowTimePicker(Platform.OS === "ios");
                if (event.type === "dismissed" || !selectedDate) return;
                setReminderTime(dateToTimeString(selectedDate));
              }}
            />
          )}
        </>
      )}

      <Pressable style={styles.saveButton} onPress={save}>
        <Text style={styles.saveButtonText}>{isEditing ? "Save changes" : "Save task"}</Text>
      </Pressable>

      {isEditing && (
        <Pressable style={styles.deleteButton} onPress={confirmDelete}>
          <Text style={styles.deleteButtonText}>Delete task</Text>
        </Pressable>
      )}
    </ScrollView>
  );
}

const createStyles = (palette: Palette) =>
  StyleSheet.create({
  container: { flex: 1, backgroundColor: palette.background },
  title: { fontSize: 22, fontWeight: "700", color: palette.textPrimary, marginBottom: 20 },
  label: { fontSize: 14, color: palette.textSecondary, marginTop: 16, marginBottom: 6 },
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
  hint: { fontSize: 13, color: palette.textMuted, lineHeight: 19, marginTop: 8 },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  iconGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 },
  iconChoice: {
    width: 46,
    height: 46,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  iconChoiceSelected: { borderColor: palette.highlight, borderWidth: 2 },
  iconGlyph: { fontSize: 22 },
  iconNone: { fontSize: 11, color: palette.textMuted },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  chipSelected: { backgroundColor: palette.accent, borderColor: palette.accent },
  chipText: { color: palette.textPrimary, fontSize: 13 },
  chipTextSelected: { color: palette.onAccent },
  reminderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 20,
  },
  timeButton: {
    marginTop: 12,
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: palette.surface,
    alignSelf: "flex-start",
  },
  timeButtonText: { fontSize: 16, color: palette.textPrimary },
  saveButton: {
    marginTop: 32,
    backgroundColor: palette.accent,
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: "center",
  },
  saveButtonText: { color: palette.onAccent, fontWeight: "600", fontSize: 16 },
  deleteButton: {
    marginTop: 12,
    paddingVertical: 16,
    alignItems: "center",
  },
  deleteButtonText: { color: palette.danger, fontWeight: "600", fontSize: 15 },
  });
