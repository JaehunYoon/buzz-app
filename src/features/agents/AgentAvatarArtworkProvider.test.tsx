// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { avatarMedia } from "../../shared/avatar-source";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { agentAvatars } from "./avatar-packs";
import { AgentAvatarArtworkProvider } from "./AgentAvatarArtworkProvider";

afterEach(cleanup);

it("uses bundled static portraits for recognized pack URLs across avatar sizes", () => {
  const pack = agentAvatars[0];
  const next = agentAvatars[1];
  if (!pack || !next) throw new Error("Missing avatar fixtures");
  const avatars = (src: string) => (
    <AgentAvatarArtworkProvider>
      <Avatar src={src} alt="Agent in chat" fallback="Agent" size="small" />
      <Avatar
        src={pack.preview}
        alt="Agent in profile"
        fallback="Agent"
        size="large"
      />
    </AgentAvatarArtworkProvider>
  );
  const view = render(avatars(pack.url));
  for (const name of ["Agent in chat", "Agent in profile"]) {
    const avatar = view.getByRole("img", { name });
    expect(avatar.querySelector("video")).toBeNull();
    expect(avatar.querySelector("img")).toHaveAttribute("src", pack.preview);
    expect(avatar.querySelector("img")).toHaveAttribute("data-loaded", "true");
  }
  view.rerender(avatars(next.url));
  const chat = view.getByRole("img", { name: "Agent in chat" });
  expect(chat.querySelector("img")).toHaveAttribute("src", next.preview);
  expect(chat.querySelector("video")).toBeNull();
});

it("preserves ordinary image loading and fallback for unrecognized portraits", () => {
  const view = render(
    <AgentAvatarArtworkProvider>
      <Avatar
        src="https://example.test/person.png"
        alt="Person"
        fallback="Person"
      />
    </AgentAvatarArtworkProvider>,
  );
  const avatar = view.getByRole("img", { name: "Person" });
  const image = avatar.querySelector("img");
  if (!image) throw new Error("Missing ordinary image");
  expect(image).toHaveAttribute("src", "https://example.test/person.png");
  fireEvent.load(image);
  expect(image).toHaveAttribute("data-loaded", "true");
  fireEvent.error(image);
  expect(avatar).toHaveTextContent("P");
  expect(avatar.querySelector("img")).toBeNull();
});

it("shows the surface behind an animated avatar's cutout still", () => {
  const still = "https://relay.test/media/still.png";
  const photo = "https://relay.test/media/photo.png";
  const picture = `${still}#buzz-anim=${encodeURIComponent("https://relay.test/media/animation.png")}`;
  // Like the relay transport, which drops the fragment before authorizing.
  const media = (url: string) => `/media/small/${url.split("#", 1)[0]}`;
  const view = render(
    <AgentAvatarArtworkProvider>
      <Avatar
        src={avatarMedia(picture, media)}
        alt="Cutout"
        fallback="Cutout"
      />
      <Avatar src={avatarMedia(photo, media)} alt="Photo" fallback="Photo" />
    </AgentAvatarArtworkProvider>,
  );
  const image = (name: string) =>
    view.getByRole("img", { name }).querySelector("img");
  // The still loads the same URL that request warming prepared.
  expect(image("Cutout")).toHaveAttribute("src", media(still));
  expect(image("Cutout")).toHaveAttribute("data-transparent");
  expect(image("Photo")).not.toHaveAttribute("data-transparent");
  const cutout = image("Cutout");
  if (!cutout) throw new Error("Missing cutout image");
  fireEvent.error(cutout);
  expect(view.getByRole("img", { name: "Cutout" })).toHaveTextContent("C");
});
