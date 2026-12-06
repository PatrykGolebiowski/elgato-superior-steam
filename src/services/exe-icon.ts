import fs from "fs/promises";

// Resource types in a Windows program.
const RT_ICON = 3;
const RT_GROUP_ICON = 14;

// Nobody needs to read more than this for an icon; guards against a damaged file.
const MAX_SECTION_BYTES = 64 * 1024 * 1024;

type Section = { virtualAddress: number; virtualSize: number; rawSize: number; rawOffset: number };

/**
 * The resource section of a program (`.exe`, `.dll`): its bytes and where they are in
 * memory. `null` when the file is no program or has no resources.
 */
async function readResourceSection(file: string): Promise<{ data: Buffer; rva: number } | null> {
  const handle = await fs.open(file, "r");
  try {
    const header = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead < 64 || header.toString("latin1", 0, 2) !== "MZ") return null;

    const pe = header.readUInt32LE(0x3c);
    if (pe + 24 > bytesRead || header.toString("latin1", pe, pe + 4) !== "PE\0\0") return null;

    const sectionCount = header.readUInt16LE(pe + 6);
    const optionalSize = header.readUInt16LE(pe + 20);
    const optional = pe + 24;
    const magic = header.readUInt16LE(optional);
    // Data directory 2 holds the resources; where the directories start depends on 32/64 bit.
    const directories = optional + (magic === 0x20b ? 112 : 96);
    if (directories + 24 > bytesRead) return null;
    const resourceRva = header.readUInt32LE(directories + 16);
    if (resourceRva === 0) return null;

    const sections: Section[] = [];
    for (let i = 0; i < sectionCount; i++) {
      const at = optional + optionalSize + i * 40;
      if (at + 40 > bytesRead) break;
      sections.push({
        virtualSize: header.readUInt32LE(at + 8),
        virtualAddress: header.readUInt32LE(at + 12),
        rawSize: header.readUInt32LE(at + 16),
        rawOffset: header.readUInt32LE(at + 20),
      });
    }

    const section = sections.find(
      (s) => resourceRva >= s.virtualAddress && resourceRva < s.virtualAddress + Math.max(s.virtualSize, s.rawSize),
    );
    if (!section || section.rawSize > MAX_SECTION_BYTES) return null;

    const data = Buffer.alloc(section.rawSize);
    await handle.read(data, 0, data.length, section.rawOffset);
    // Work relative to the resource directory, wherever it is in its section.
    const start = resourceRva - section.virtualAddress;
    return { data: data.subarray(start), rva: resourceRva };
  } finally {
    await handle.close();
  }
}

/**
 * Pick an icon out of a program's resources and put it together as an .ico file:
 * the program's own icon, the one Windows shows for it. `null` when it has none.
 */
export function iconFromResources(data: Buffer, rva: number): Buffer | null {
  // Entries of a resource directory: [ID or name, offset of a directory or of data].
  const entries = (offset: number): { id: number; target: number; isDirectory: boolean }[] => {
    const count = data.readUInt16LE(offset + 12) + data.readUInt16LE(offset + 14);
    return Array.from({ length: count }, (_, i) => {
      const at = offset + 16 + i * 8;
      const target = data.readUInt32LE(at + 4);
      return { id: data.readUInt32LE(at), target: target & 0x7fffffff, isDirectory: (target & 0x80000000) !== 0 };
    });
  };

  // The data of the first language of a resource.
  const leaf = (target: number, isDirectory: boolean): Buffer | null => {
    while (isDirectory) {
      const first = entries(target)[0];
      if (!first) return null;
      ({ target, isDirectory } = first);
    }
    const dataRva = data.readUInt32LE(target);
    const size = data.readUInt32LE(target + 4);
    const from = dataRva - rva;
    if (from < 0 || from + size > data.length) return null;
    return data.subarray(from, from + size);
  };

  const types = entries(0);
  const groups = types.find((t) => t.id === RT_GROUP_ICON && t.isDirectory);
  const icons = types.find((t) => t.id === RT_ICON && t.isDirectory);
  if (!groups || !icons) return null;

  // Windows shows the first group.
  const group = entries(groups.target)[0];
  const directory = group && leaf(group.target, group.isDirectory);
  if (!directory || directory.length < 6) return null;

  const iconsById = new Map(entries(icons.target).map((entry) => [entry.id, entry]));
  const images: { entry: Buffer; image: Buffer }[] = [];
  const count = directory.readUInt16LE(4);
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 14;
    if (at + 14 > directory.length) break;
    const icon = iconsById.get(directory.readUInt16LE(at + 12));
    const image = icon && leaf(icon.target, icon.isDirectory);
    // An .ico entry is the group's entry with the image's offset in place of its ID.
    if (image) images.push({ entry: Buffer.from(directory.subarray(at, at + 12)), image });
  }
  if (images.length === 0) return null;

  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  let offset = 6 + images.length * 16;
  const entryBytes = images.map(({ entry, image }) => {
    const bytes = Buffer.alloc(16);
    entry.copy(bytes);
    bytes.writeUInt32LE(image.length, 8);
    bytes.writeUInt32LE(offset, 12);
    offset += image.length;
    return bytes;
  });

  return Buffer.concat([header, ...entryBytes, ...images.map(({ image }) => image)]);
}

/**
 * The icon of a program, as an .ico file; `null` when it cannot be read or has none.
 */
export async function readExeIcon(file: string): Promise<Buffer | null> {
  try {
    const section = await readResourceSection(file);
    return section && iconFromResources(section.data, section.rva);
  } catch {
    return null;
  }
}
