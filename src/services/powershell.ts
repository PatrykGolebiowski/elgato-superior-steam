import streamDeck from "@elgato/streamdeck";
import { exec } from "child_process";
import { promisify } from "util";

// Note: `this` means the method returns the current instance of the class. This enables method chaining
class CommandBuilder {
  private commands: string[] = [];
  private whereClause?: string;
  private selectProps?: string[];
  private sortProps?: string[];
  private firstCount?: number;
  private lastCount?: number;
  private isUnique?: boolean;
  private shouldConvertToJson?: boolean;
  private jsonDepth?: number;

  command(cmd: string): this {
    this.commands.push(cmd);
    return this;
  }

  // Optional parameters - only add if provided
  where(condition?: string): this {
    if (condition) {
      this.whereClause = condition;
    }
    return this;
  }

  select(...properties: string[]): this {
    const props = properties.flat().filter(Boolean);
    if (props.length > 0) {
      this.selectProps = props;
    }
    return this;
  }

  sort(property: string, descending = false): this {
    if (!this.sortProps) this.sortProps = [];
    this.sortProps.push(descending ? `${property} -Descending` : property);
    return this;
  }

  first(count: number): this {
    this.firstCount = count;
    return this;
  }

  last(count: number): this {
    this.lastCount = count;
    return this;
  }

  unique(): this {
    this.isUnique = true;
    return this;
  }

  json(depth: number = 2): this {
    this.shouldConvertToJson = true;
    this.jsonDepth = depth;
    return this;
  }

  build(): string {
    let result = this.commands.join("; ");

    if (this.whereClause) {
      result += ` | Where-Object {${this.whereClause}}`;
    }

    if (this.sortProps && this.sortProps.length > 0) {
      result += ` | Sort-Object ${this.sortProps.join(", ")}`;
    }

    if (this.selectProps && this.selectProps.length > 0) {
      result += ` | Select-Object ${this.selectProps.join(", ")}`;
    }

    if (this.isUnique) {
      result += " -Unique";
    }

    if (this.firstCount) {
      result += ` -First ${this.firstCount}`;
    } else if (this.lastCount) {
      result += ` -Last ${this.lastCount}`;
    }

    if (this.shouldConvertToJson) {
      const depth = this.jsonDepth || 2;
      result += ` | ConvertTo-Json -Compress -Depth ${depth}`;
    }

    return result;
  }

  // Convenience method to build and return string directly
  toString(): string {
    return this.build();
  }
}

export class PowerShell {
  private debugPrefix: string = "[PowerShell]";
  private execAsync = promisify(exec);

  /**
   * Executes a PowerShell command
   */
  private async invokeCommand<T = void>(command: CommandBuilder, outputFormat: OutputFormat = "none"): Promise<T> {
    try {
      let fullCommand: string;

      if (outputFormat === "json") {
        fullCommand = command.json().build();
      } else {
        fullCommand = command.build();
      }
      streamDeck.logger.trace(`${this.debugPrefix} Built command:`, fullCommand);
      // -NoProfile: user profiles can print to stdout (breaking JSON parsing) and slow every call down.
      const { stdout } = await this.execAsync(`powershell -NoProfile -NonInteractive -Command "${fullCommand}"`, {
        windowsHide: true,
      });

      switch (outputFormat) {
        case "none":
          return undefined as T;
        case "text":
          return stdout.trim() as T;
        case "json":
          const trimmed = stdout.trim();
          return trimmed ? JSON.parse(trimmed) : ([] as T);
      }
    } catch (error) {
      streamDeck.logger.error(`${this.debugPrefix} Command failed:`, error);
      throw error;
    }
  }

  public async readRegistryEntry(options: RegistryOptions): Promise<Record<string, any>> {
    const command = new CommandBuilder()
      .command(`Get-ItemProperty -Path '${options.path}'`)
      .where(options.filter)
      .select(...(options.properties || []));

    try {
      const result = await this.invokeCommand<Record<string, any>>(command, "json");
      return result || {};
    } catch (error) {
      streamDeck.logger.error(`Error reading registry ${options.path}:`, error);
      return {};
    }
  }

  public async getProcess(options: ProcessOptions): Promise<Process[]> {
    const command = new CommandBuilder()
      .command(`Get-Process -Name "${options.name}" -ErrorAction SilentlyContinue`)
      .where(options.filter)
      .select(...(options.properties || []));

    try {
      const result = await this.invokeCommand<Process | Process[]>(command, "json");
      if (!result) return [];
      return Array.isArray(result) ? result : [result];
    } catch (error) {
      streamDeck.logger.error(`Error searching for process ${options.name}:`, error);
      return [];
    }
  }
}
