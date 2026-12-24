import { SettingsError, type AlterApp } from "@alter/core";
import { HttpError } from "@alter/core/static";

export function settingsWriter(app: AlterApp) {
  let settingsWrite = Promise.resolve();
  return async (patch: Record<string, unknown>) => {
    const write = settingsWrite.then(async () => {
      try { app.settings.patch(patch); }
      catch (error) {
        if (error instanceof SettingsError) throw new HttpError(error.status, error.message);
        throw error;
      }
      await app.syncSettings();
    });
    settingsWrite = write.catch(() => {});
    await write;
  };
}
