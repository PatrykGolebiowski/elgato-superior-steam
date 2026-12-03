type OutputFormat = "none" | "text" | "json";

interface QueryOptions {
  filter?: string;
  properties?: string[];
}

interface ProcessOptions extends QueryOptions {
  name: string;
}

// Return types
type Process = {
  Name: string;
  ProcessName: string;
  Id: number;
  MainWindowTitle?: string;
};
