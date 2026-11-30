import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SeatSlider } from "./SeatSlider";

describe("SeatSlider", () => {
  it("positions the thumb by discrete labels and emits the matching seat count", () => {
    const onChange = vi.fn();
    render(<SeatSlider seats={10} onChange={onChange} />);

    expect(screen.getByRole("slider", { name: "Quantidade de colaboradores" })).toHaveAttribute("aria-valuenow", "2");
    fireEvent.click(screen.getByRole("button", { name: "50" }));
    expect(onChange).toHaveBeenCalledWith(50);
  });
});
