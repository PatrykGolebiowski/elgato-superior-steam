import { describe, it, expect } from "vitest";
import { PowerShell } from "../../src/services/powershell.js";

// We're testing the CommandBuilder indirectly through PowerShell's private class
// So we'll test the build patterns by checking the actual command strings

describe("PowerShell CommandBuilder", () => {
  describe("basic command building", () => {
    it("should build a simple command", () => {
      // We can't directly test CommandBuilder since it's private,
      // but we can observe the behavior through PowerShell methods
      const ps = new PowerShell();

      // Test that the PowerShell class exists and has the expected methods
      expect(ps).toBeDefined();
      expect(ps.getProcess).toBeDefined();
      expect(ps.readRegistryEntry).toBeDefined();
    });
  });
});

describe("PowerShell command patterns", () => {
  it("should handle process queries", async () => {
    const ps = new PowerShell();

    // This will attempt to find a non-existent process named "nonexistent-test-process"
    // Should return empty array
    const result = await ps.getProcess({ name: "nonexistent-test-process-12345" });

    expect(Array.isArray(result)).toBe(true);
  });

});

describe("PowerShell registry operations", () => {
  it("should handle registry read errors gracefully", async () => {
    const ps = new PowerShell();

    // Try to read a non-existent registry path
    const result = await ps.readRegistryEntry({
      path: "HKLM:\\NonExistent\\Test\\Path\\12345",
    });

    // Should return empty object on error
    expect(result).toEqual({});
  });

  it("should read registry entry", async () => {
    const ps = new PowerShell();

    // Try to read a non-existent registry path
    const result = await ps.readRegistryEntry({
      path: "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\",
    });

    // Should return empty object on error
    expect(result).toHaveProperty("SystemRoot");
  });
});
