import { systemPreferences, type Session } from "electron";

function windowsAllowsAudio() {
  if (process.platform !== "win32") return true;
  const status = systemPreferences.getMediaAccessStatus("microphone");
  return status !== "denied" && status !== "restricted";
}

export function configureMicrophone(session: Session, trusted: (url: string) => boolean) {
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    return permission === "media" && details.mediaType === "audio" && details.isMainFrame &&
      !!contents && trusted(contents.getURL()) && trusted(origin) &&
      (!details.securityOrigin || trusted(details.securityOrigin)) && windowsAllowsAudio();
  });

  session.setPermissionRequestHandler((contents, permission, done, details) => {
    const valid = () => !contents.isDestroyed() && trusted(contents.getURL()) && trusted(details.requestingUrl) &&
      (!("securityOrigin" in details) || !details.securityOrigin || trusted(details.securityOrigin));
    if (permission !== "media" || !details.isMainFrame || !("mediaTypes" in details) ||
        details.mediaTypes?.length !== 1 || details.mediaTypes[0] !== "audio" || !valid()) return done(false);
    if (process.platform !== "darwin") return done(windowsAllowsAudio());
    const status = systemPreferences.getMediaAccessStatus("microphone");
    if (status !== "not-determined") return done(status === "granted");
    void systemPreferences.askForMediaAccess("microphone").then(
      allowed => done(allowed && valid()),
      error => { console.error("申请麦克风权限失败", error); done(false); },
    );
  });
}
