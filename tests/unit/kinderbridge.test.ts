import { describe, expect, it } from 'bun:test';
import { getKinderBridgeStatus, parseKinderConnectCsv } from '@/lib/kinderbridge';

describe('Ohio KinderConnect CSV Parser & KinderBridge Adapter', () => {
  it('parses standard KinderConnect CSV with 12h times, MM/DD/YYYY dates, and Absent/PD rows', () => {
    const csv = [
      'ChildID,ChildName,ServiceDate,TimeIn,TimeOut,Status,SponsorName',
      'KC-441021,Aaliyah Grace Washington,11/20/2026,1:00 PM,10:20 PM,Present,Keisha Washington',
      'KC-441088,Zion Malik Simmons,2026-11-20,,,Absent,Latoya Simmons',
      'KC-441099,Maya Brooks,11/21/2026,07:45,16:15,PD Day,Chris Brooks',
    ].join('\n');

    const { rows, errors } = parseKinderConnectCsv(csv);
    expect(errors).toHaveLength(0);
    expect(rows).toHaveLength(3);

    expect(rows[0]).toMatchObject({
      kinderConnectId: 'KC-441021',
      childName: 'Aaliyah Grace Washington',
      serviceDate: '2026-11-20',
      checkInTime: '13:00',
      checkOutTime: '22:20',
      absentType: null,
      sponsorName: 'Keisha Washington',
    });

    expect(rows[1]).toMatchObject({
      kinderConnectId: 'KC-441088',
      serviceDate: '2026-11-20',
      checkInTime: null,
      checkOutTime: null,
      absentType: 'absent',
    });

    expect(rows[2]).toMatchObject({
      kinderConnectId: 'KC-441099',
      absentType: 'pd_day',
    });
  });

  it('reports csv_bridge mode when KinderBridge API secrets are absent and api_live when present', () => {
    expect(getKinderBridgeStatus({}).mode).toBe('csv_bridge');
    expect(
      getKinderBridgeStatus({
        KINDERBRIDGE_API_URL: 'https://api.kindersystems.com',
        KINDERBRIDGE_PROVIDER_ID: 'OH-2026-4410',
        KINDERBRIDGE_API_KEY: 'secret',
      }).mode
    ).toBe('api_live');
  });
});
