import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { WebVitalsReporter } from "./WebVitalsReporter";

const medirWebVitals = vi.fn();

vi.mock("@/lib/web-vitals", () => ({ medirWebVitals }));

describe("WebVitalsReporter", () => {
  beforeEach(() => {
    medirWebVitals.mockReset();
  });

  it("starts measurement after loading the deferred module", async () => {
    render(<WebVitalsReporter />);

    await vi.waitFor(() => expect(medirWebVitals).toHaveBeenCalledOnce());
  });

  it("does not start measurement after unmounting", async () => {
    const view = render(<WebVitalsReporter />);
    view.unmount();

    await Promise.resolve();
    expect(medirWebVitals).not.toHaveBeenCalled();
  });
});
