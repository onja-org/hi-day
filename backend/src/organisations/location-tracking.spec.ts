import {
  cleanLocation,
  distanceMeters,
  jobSiteAt,
  type JobSiteArea,
} from './location-tracking';

describe('cleanLocation', () => {
  it('keeps a usable fix, rounding its accuracy', () => {
    expect(
      cleanLocation({ latitude: -18.9, longitude: 47.5, accuracyMeters: 12.6 }),
    ).toEqual({ latitude: -18.9, longitude: 47.5, accuracyMeters: 13 });
  });

  it.each([
    ['nothing', undefined],
    ['a string', 'here'],
    ['missing accuracy', { latitude: 1, longitude: 2 }],
    ['numbers as text', { latitude: '1', longitude: '2', accuracyMeters: '3' }],
    ['NaN', { latitude: NaN, longitude: 2, accuracyMeters: 3 }],
    ['infinity', { latitude: 1, longitude: Infinity, accuracyMeters: 3 }],
    [
      'latitude past the pole',
      { latitude: 91, longitude: 2, accuracyMeters: 3 },
    ],
    [
      'longitude off the map',
      { latitude: 1, longitude: -181, accuracyMeters: 3 },
    ],
    ['an invalid iOS fix', { latitude: 1, longitude: 2, accuracyMeters: -1 }],
    ['a cell-tower guess', { latitude: 1, longitude: 2, accuracyMeters: 9000 }],
  ])('drops %s instead of refusing the tap', (_label, raw) => {
    expect(cleanLocation(raw)).toBeNull();
  });
});

describe('distanceMeters', () => {
  it('measures one degree of latitude as about 111 km', () => {
    const d = distanceMeters(
      { latitude: 0, longitude: 0 },
      { latitude: 1, longitude: 0 },
    );
    expect(d).toBeGreaterThan(111_000);
    expect(d).toBeLessThan(111_400);
  });
});

describe('jobSiteAt', () => {
  // About 0.001° of latitude is 111 m.
  const office: JobSiteArea = {
    name: 'Office',
    latitude: -18.9,
    longitude: 47.5,
    radiusMeters: 150,
  };
  const yard: JobSiteArea = {
    name: 'Yard',
    latitude: -18.9015,
    longitude: 47.5,
    radiusMeters: 300,
  };

  it('names the site a fix falls inside', () => {
    expect(
      jobSiteAt({ latitude: -18.9005, longitude: 47.5, accuracyMeters: 10 }, [
        office,
      ])?.name,
    ).toBe('Office');
  });

  it('names no site for a fix outside every radius', () => {
    expect(
      jobSiteAt({ latitude: -18.91, longitude: 47.5, accuracyMeters: 10 }, [
        office,
      ]),
    ).toBeNull();
  });

  it('picks the nearest centre when sites overlap', () => {
    const nearYard = { latitude: -18.9012, longitude: 47.5, accuracyMeters: 5 };
    expect(jobSiteAt(nearYard, [office, yard])?.name).toBe('Yard');
  });
});
