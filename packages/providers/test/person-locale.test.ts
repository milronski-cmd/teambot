import type { Locale } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import type { RoutingPolicy } from "@teambot/contracts";
import { apiError, gatewayWith, memoryBus, scripted, textParts, user } from "./helpers.ts";

const SONNET = "anthropic:claude-sonnet-5";
const GPT = "openai:gpt-5.4";
const routing = (roles: RoutingPolicy["roles"]): RoutingPolicy => ({ roles });
const choice = (primary: string, fallback: string[] = []) => ({ primary, fallback, pauseInsteadOfWeakerFallback: false });

const notices = (events: { type: string; data: unknown }[]) => events.flatMap((e) => (e.type === "system" ? [(e.data as { message: string }).message] : []));

describe("model gateway notices in Settings.locale", () => {
  it("an unknown price and a failover are reported in the person's language, read when written", async () => {
    let locale: Locale = "nl";
    const { bus, events } = memoryBus();
    const odd = scripted("openai:gpt-unknown-9", [textParts("x"), textParts("x")]);
    const { gw } = gatewayWith({ "openai:gpt-unknown-9": odd }, routing({ act: choice("openai:gpt-unknown-9") }), { events: bus, locale: () => locale });
    await gw.generate({ messages: [user("x")] });
    expect(notices(events)).toEqual(["Voor openai:gpt-unknown-9 is geen prijs bekend: de kosten tellen als 0 en budgetten kunnen het niet stoppen. Voeg een prijs toe bij de prijsaanpassingen."]);

    const failing = memoryBus();
    const sonnet = scripted(SONNET, [apiError(401)]);
    const gpt = scripted(GPT, [textParts("ok")]);
    locale = "en";
    const second = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), { events: failing.bus, locale: () => locale });
    locale = "nl";
    await second.gw.generate({ messages: [user("x")] });
    expect(notices(failing.events)).toContain(`De sleutel van anthropic is geweigerd; anthropic wordt overgeslagen tot de sleutel verandert; ${GPT} wordt geprobeerd.`);
  });
});
