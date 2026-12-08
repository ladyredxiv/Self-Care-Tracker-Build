/**
 * Household share file I/O: writing the shared list out through the share sheet,
 * and reading a housemate's copy back in. The format, validation and merge rules
 * all live in utils/householdFormat.ts.
 *
 * Mirrors src/backup.ts deliberately — same expo-file-system v19 File/Paths API
 * (SDK 54), same cache-then-share route, same "validate, then let the caller
 * confirm" split.
 */

import * as DocumentPicker from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";

import { buildShareForHousehold } from "./db/selectors";
import {
  describeHouseholdShare,
  HouseholdShareFile,
  householdShareFileName,
  parseHouseholdShare,
  serializeHouseholdShare,
} from "./utils/householdFormat";

export type ShareResult = { ok: true; fileName: string } | { ok: false; error: string };
export type PickShareResult =
  | { ok: true; file: HouseholdShareFile; summary: string }
  | { ok: false; error: string };

/**
 * Writes the household's shared list to the cache directory and hands it to the
 * share sheet, so it can go to a housemate however they already talk — message,
 * email, a shared folder. Cache is the right home: once it's been sent, the local
 * copy is disposable.
 */
export async function shareHousehold(): Promise<ShareResult> {
  try {
    const sharedAt = new Date().toISOString();
    const share = buildShareForHousehold(sharedAt);
    if (!share) return { ok: false, error: "This device isn't in a household yet." };

    const fileName = householdShareFileName(sharedAt);
    const file = new File(Paths.cache, fileName);
    file.create({ overwrite: true });
    file.write(serializeHouseholdShare(share));

    if (!(await Sharing.isAvailableAsync())) {
      // Nothing to share with, but the file was still written — tell them where.
      return {
        ok: false,
        error: `Sharing isn't available on this device. Saved to ${file.uri}`,
      };
    }

    await Sharing.shareAsync(file.uri, {
      mimeType: "application/json",
      dialogTitle: "Send your household list",
      UTI: "public.json",
    });

    return { ok: true, fileName };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
}

/**
 * Prompts for a household file and validates it. Deliberately does NOT apply it —
 * the caller confirms first, since this is how someone joins a household and how
 * a shared list gets overwritten.
 */
export async function pickHouseholdShare(): Promise<PickShareResult | null> {
  try {
    const picked = await DocumentPicker.getDocumentAsync({
      // Some Android file providers report JSON as octet-stream, so accept both
      // rather than hiding the file from the picker.
      type: ["application/json", "application/octet-stream"],
      copyToCacheDirectory: true,
    });

    if (picked.canceled || !picked.assets?.length) return null;

    const text = await new File(picked.assets[0].uri).text();
    const parsed = parseHouseholdShare(text);
    if (!parsed.ok) return { ok: false, error: parsed.error };

    return { ok: true, file: parsed.file, summary: describeHouseholdShare(parsed.file) };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
