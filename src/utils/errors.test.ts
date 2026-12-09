import { describe, it, expect } from 'vitest';
import { AppError, ValidationError } from './errors';

describe('Error Utilities', () => {
  it('creates an AppError with message and code', () => {
    const error = new AppError('Something went wrong', 'INTERNAL_ERROR', 500);
    expect(error.message).toBe('Something went wrong');
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.statusCode).toBe(500);
  });

  it('creates a ValidationError for invalid input', () => {
    const error = new ValidationError('Invalid email format');
    expect(error.message).toBe('Invalid email format');
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.statusCode).toBe(400);
  });
});
