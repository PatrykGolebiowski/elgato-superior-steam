type OutputFormat = "none" | "text" | "json";

interface QueryOptions {
  filter?: string;
  properties?: string[];
}

interface ProcessOptions extends QueryOptions {
  name: string;
}

interface RegistryOptions extends QueryOptions {
  path: string;
}

// Return types
type Process = {
  Name: string;
  ProcessName: string;
  Id: number;
  MainWindowTitle?: string;
};
