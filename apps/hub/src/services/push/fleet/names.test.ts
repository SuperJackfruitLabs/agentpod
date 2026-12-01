import { describe, expect, test } from "bun:test";

import { cardName } from "./names";

describe("the name on the card", () => {
  test("a profile slug reads as the agent's name, as supermessage shows it", () => {
    expect(cardName("writer-jasmine", "@agent_writer-jasmine:hs")).toBe("Writer Jasmine");
    expect(cardName("super_cedar", "@agent_super_cedar:hs")).toBe("Super Cedar");
    expect(cardName("coder-elm", "@agent_coder-elm:hs")).toBe("Coder Elm");
  });

  test("a name a person wrote is left exactly as written", () => {
    expect(cardName("Research Ray", "@agent_research-rowan:hs")).toBe("Research Ray");
    expect(cardName("iOS helper", "@agent_ios:hs")).toBe("iOS helper");
    expect(cardName("Hermes", "@agent_hermes:hs")).toBe("Hermes");
  });

  test("with no display name, the Matrix localpart, read the same way", () => {
    expect(cardName("", "@agent_artistic-iris:id.agentpod.dev")).toBe("Artistic Iris");
    expect(cardName("  ", "@iris:hs")).toBe("Iris");
  });
});
