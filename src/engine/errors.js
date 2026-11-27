/**
 * Named failure. Every failure the sorter can raise is tagged with the stage it
 * occurred in, so a caller never has to guess whether the returned data is
 * trustworthy. A failed sort never publishes an output file.
 */
export class SortFailure extends Error {
  /**
   * @param {string} stage one of: plan | generate-runs | inject-faults |
   *   validate-runs | merge | finalize | verify-output
   * @param {string} code stable machine-readable reason
   * @param {string} message human explanation
   * @param {object} [details]
   */
  constructor(stage, code, message, details = {}) {
    super(message);
    this.name = 'SortFailure';
    this.stage = stage;
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      name: this.name,
      stage: this.stage,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

export const STAGES = [
  'plan',
  'generate-runs',
  'inject-faults',
  'validate-runs',
  'merge',
  'finalize',
  'verify-output',
];
