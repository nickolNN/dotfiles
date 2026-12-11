import { describe, expect, it } from 'vitest';
import {
  formatAvgSpeed,
  formatCompactionTokens,
  formatCost,
  formatFileSize,
  formatFileCount,
  formatInstantSpeed,
  formatTokens,
} from './format';

describe('lib/format', () => {
  it('formatTokens масштабирует k/M, обрабатывает null/0 и убирает .0', () => {
    expect(formatTokens(null)).toBe('—');
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1000)).toBe('1k');
    expect(formatTokens(1234)).toBe('1.2k');
    expect(formatTokens(1_000_000)).toBe('1M');
  });

  it('formatTokens с keepZeroFraction сохраняет один знак после точки', () => {
    expect(formatTokens(1000, { keepZeroFraction: true })).toBe('1.0k');
    expect(formatTokens(1_500_000, { keepZeroFraction: true })).toBe('1.5M');
  });

  it('formatInstantSpeed и formatAvgSpeed различаются округлением', () => {
    expect(formatInstantSpeed(63.5)).toBe('63.5');
    expect(formatInstantSpeed(42)).toBe('42.0');
    expect(formatAvgSpeed(42.4)).toBe('42');
    expect(formatAvgSpeed(42.6)).toBe('43');
  });

  it('formatCompactionTokens: null/0 → —, иначе token scale с .0', () => {
    expect(formatCompactionTokens(null)).toBe('—');
    expect(formatCompactionTokens(0)).toBe('—');
    expect(formatCompactionTokens(1500)).toBe('1.5k');
  });

  it('formatCost убирает хвостовые нули', () => {
    expect(formatCost(0)).toBe('$0');
    expect(formatCost(0.0123)).toBe('$0.0123');
    expect(formatCost(0.01)).toBe('$0.01');
  });

  it('formatCost с estimate печатает ≈ перед суммой', () => {
    expect(formatCost(0.0123, true)).toBe('≈$0.0123');
    expect(formatCost(0.0123, false)).toBe('$0.0123');
    expect(formatCost(1.5, true)).toBe('≈$1.5');
    expect(formatCost(0, true)).toBe('≈$0');
  });

  it('formatFileSize использует Б/КБ/МБ', () => {
    expect(formatFileSize(512)).toBe('512 Б');
    expect(formatFileSize(1536)).toBe('1.5 КБ');
    expect(formatFileSize(10 * 1024)).toBe('10 КБ');
    expect(formatFileSize(2 * 1024 * 1024)).toBe('2.0 МБ');
  });

  it('formatFileCount склоняет «файл» по-русски', () => {
    expect(formatFileCount(0)).toBe('0 файлов');
    expect(formatFileCount(1)).toBe('1 файл');
    expect(formatFileCount(2)).toBe('2 файла');
    expect(formatFileCount(4)).toBe('4 файла');
    expect(formatFileCount(5)).toBe('5 файлов');
    expect(formatFileCount(11)).toBe('11 файлов');
    expect(formatFileCount(14)).toBe('14 файлов');
    expect(formatFileCount(21)).toBe('21 файл');
    expect(formatFileCount(104)).toBe('104 файла');
    expect(formatFileCount(2531)).toBe('2531 файл');
    expect(formatFileCount(2532)).toBe('2532 файла');
    expect(formatFileCount(2535)).toBe('2535 файлов');
  });
});
