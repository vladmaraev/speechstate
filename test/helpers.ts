import { AnyActor, waitFor } from "xstate";

export function getView(snapshot: any): string | undefined {
  const metaTS: { view?: string } = Object.values(snapshot.getMeta())[0] || {
    view: undefined,
  };
  return metaTS.view;
}

export function waitForView(
  actor: AnyActor,
  view: string,
  timeout: number = 1000,
) {
  return waitFor(
    actor.getSnapshot().context.ssRef,
    (snapshot) => {
      return getView(snapshot) === view;
    },
    {
      timeout: timeout /** allowed time to transition to the expected state */,
    },
  );
}

export const pause = (t: number) =>
  new Promise((resolve) =>
    setTimeout(() => {
      resolve("ok");
    }, t),
  );

export async function loginOrdWizardForVoiceLiveE2E(
  email: string | undefined,
  password: string | undefined,
) {
  if (!email && !password) return;
  if (!email || !password) {
    throw new Error(
      "Set both VITE_VOICE_LIVE_TEST_EMAIL and VITE_VOICE_LIVE_TEST_PASSWORD in .env, or leave both unset to use a public development token route",
    );
  }

  const loginPage = await fetch("/users/log-in", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!loginPage.ok) {
    throw new Error(
      `OrdWizard login page request failed with status ${loginPage.status}`,
    );
  }

  const html = await loginPage.text();
  const csrfToken = new DOMParser()
    .parseFromString(html, "text/html")
    .querySelector<HTMLInputElement>('input[name="_csrf_token"]')?.value;
  if (!csrfToken) {
    throw new Error("OrdWizard login page did not include a CSRF token");
  }

  const form = new URLSearchParams({
    _csrf_token: csrfToken,
    "user[email]": email,
    "user[password]": password,
    "user[remember_me]": "false",
  });
  const loginResponse = await fetch("/users/log-in", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const finalPath = new URL(loginResponse.url).pathname;
  if (!loginResponse.ok || finalPath === "/users/log-in") {
    throw new Error("OrdWizard E2E login failed; check the test account values in .env");
  }
}
