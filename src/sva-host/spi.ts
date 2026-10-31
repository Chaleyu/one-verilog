const TOTAL_CYCLES = 23;

interface Phase {
  readonly startCycle: number;
  readonly duration: number;
  readonly wave: string;
}

/**
 * A renderable JWave SPI transaction example derived from the WaveRenderSVA
 * upstream template. It is an editable diagram example, not a protocol checker.
 */
export function createSpiWaveformExample(): string {
  const phases: Readonly<Record<string, readonly Phase[]>> = {
    spi_clk: [
      { startCycle: 1, duration: 3, wave: "0.." },
      { startCycle: 4, duration: 16, wave: "0lhlhlhlhlhlhlhl" },
      { startCycle: 20, duration: 4, wave: "0..." },
    ],
    cs: [
      { startCycle: 1, duration: 3, wave: "1.." },
      { startCycle: 4, duration: 16, wave: "0..............." },
      { startCycle: 20, duration: 4, wave: "1..." },
    ],
    mosi: [
      { startCycle: 1, duration: 3, wave: "0.." },
      { startCycle: 4, duration: 16, wave: "0=.....=.....=." },
      { startCycle: 20, duration: 4, wave: "0..." },
    ],
    miso: [
      { startCycle: 1, duration: 3, wave: "z.." },
      { startCycle: 4, duration: 16, wave: "z=.....=.....=." },
      { startCycle: 20, duration: 4, wave: "z..." },
    ],
  };
  const signal = [
    { name: "clk", wave: "p".repeat(TOTAL_CYCLES) },
    ...Object.entries(phases).map(([name, values]) => ({
      name,
      wave: renderPhases(values),
      ...(name === "mosi" || name === "miso"
        ? { data: ["D0", "D1", "D2"] }
        : {}),
    })),
  ];
  return `${JSON.stringify({
    $schema: "./jwave.schema.json",
    signal,
    config: { hscale: 1, skin: "default" },
    head: { text: "SPI Transaction", tock: 0 },
    foot: {
      text: "Editable example only; not a complete protocol checker.",
      tock: TOTAL_CYCLES,
    },
  }, null, 2)}\n`;
}

function renderPhases(phases: readonly Phase[]): string {
  const wave = Array.from({ length: TOTAL_CYCLES }, () => ".");
  for (const phase of phases) {
    for (
      let offset = 0;
      offset < phase.duration && offset < phase.wave.length;
      offset += 1
    ) {
      const target = phase.startCycle - 1 + offset;
      if (target >= 0 && target < wave.length) {
        wave[target] = phase.wave[offset] ?? ".";
      }
    }
  }
  return wave.join("");
}
