import { validateSubjectFields } from './taxonomy.js';

export class ClassificationError extends Error {
  constructor(message = 'malformed AI response') {
    super(message);
    this.code = 'malformed_ai_response';
  }
}

export function normalizeClassification(value, { taxonomy } = {}) {
  try {
    return validateSubjectFields(value, taxonomy);
  } catch (error) {
    throw new ClassificationError(error.message);
  }
}

