import type { BundledPlugin } from "../../src/plugins/manager";
import type { MessagePageLink } from "../../src/features/pages/service";

declare global {
  interface Window {
    fixtureSearchLinks?: {
      validations: number;
      valid: boolean;
      register(link: MessagePageLink): void;
      revoke(id: string): void;
    };
  }
}

export const messageSearchLinksFixture: BundledPlugin = {
  manifest: {
    id: "fixture.search-links",
    name: "Search links fixture",
    apiVersion: 1,
  },
  enabledByDefault: false,
  module: {
    inject: ["pages"],
    apply(ctx) {
      const disposers = new Map<string, () => void>();
      const control = {
        validations: 0,
        valid: true,
        register(link: MessagePageLink) {
          const dispose = ctx.pages.registerMessageLink?.(link);
          if (dispose) disposers.set(link.id, dispose);
        },
        revoke(id: string) {
          disposers.get(id)?.();
          disposers.delete(id);
        },
      };
      window.fixtureSearchLinks = control;
      ctx.pages.register({
        id: "board",
        title: "Project board",
        component: ({ navigation }) => {
          const target = navigation?.target;
          return (
            <p>
              Project destination:{" "}
              {target?.kind === "page" && String(target.route?.params)}
            </p>
          );
        },
        route: {
          version: 1,
          validate(params) {
            control.validations++;
            return control.valid && typeof params === "string";
          },
        },
      });
      ctx.effect(() => () => {
        delete window.fixtureSearchLinks;
      });
    },
  },
};
