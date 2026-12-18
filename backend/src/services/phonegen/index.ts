/**
 * The registry of vendor generators. To support a new vendor: add the template rows to
 * `features` and the firmware releases to `general` (the Phones tab reads them), write
 * <vendor>.ts next to this file exporting a VendorGenerator, and add it to GENERATORS below.
 */

import { digiumGenerator } from './digium';
import { digiumPGenerator } from './digiump';
import { polycomGenerator } from './polycom';
import type { VendorGenerator } from './types';
import { yealinkGenerator } from './yealink';

export const GENERATORS: readonly VendorGenerator[] = [digiumGenerator, digiumPGenerator, yealinkGenerator, polycomGenerator];

/** The generator for a phone type, or undefined when OpDesk has none (the type is then not written). */
export function generatorFor(type: string): VendorGenerator | undefined {
  return GENERATORS.find((g) => g.matches(type));
}

export type { GenResult, PhoneContext, VendorGenerator } from './types';
