import { describe, it, expect } from 'vitest';
import { StandIns, restoreNames } from '../standIns.js';

describe('StandIns', () => {
  it('replaces a host in every spelling and its domain separately', () => {
    const s = new StandIns();
    s.addHost('WS-014.corp.example');
    expect(s.apply('starting on ws-014, fqdn WS-014.CORP.EXAMPLE, mail.corp.example')).toBe(
      'starting on HOST-1, fqdn HOST-1.DOMAIN-1, mail.DOMAIN-1',
    );
  });

  it('numbers names in the order they are added, so the same input gives the same text', () => {
    const build = () => {
      const s = new StandIns();
      s.addHost('alpha');
      s.addHost('bravo');
      s.addHost('ALPHA');
      return s.apply('alpha bravo');
    };
    expect(build()).toBe('HOST-1 HOST-2');
    expect(build()).toBe(build());
  });

  it('does not replace a name inside a longer word, and does replace it beside a dash or an underscore', () => {
    const s = new StandIns();
    s.addHost('web');
    expect(s.apply('web webserver web2 my-web web_notes.txt web.')).toBe('HOST-1 webserver web2 my-HOST-1 HOST-1_notes.txt HOST-1.');
  });

  it('adds the parent domains of a host, so another host of the organization is covered', () => {
    const s = new StandIns();
    s.addHost('ws1.corp.example.com');
    expect(s.apply('ws1 intranet.example.com corp.example.com github.com')).toBe('HOST-1 intranet.DOMAIN-2 DOMAIN-1 github.com');
  });

  it('does not take a suffix like .local for an organization', () => {
    const s = new StandIns();
    s.addHost('Marias-MacBook-Air.local');
    expect(s.apply('/usr/local/bin on marias-macbook-air.local, Local Service')).toBe('/usr/local/bin on HOST-1.local, Local Service');
  });

  it('learns a profile name in any case, whole when it has a space, and never past its end', () => {
    const s = new StandIns();
    s.learn('c:\\users\\jsmith\\appdata\\x and C:\\Users\\Ana Ruiz\\Desktop and C:\\Users\\okafor. Done. and /home/lee:/bin/bash');
    expect(s.table()).toEqual({ 'USER-1': 'jsmith', 'USER-2': 'Ana Ruiz', 'USER-3': 'Ana', 'USER-4': 'Ruiz', 'USER-5': 'okafor', 'USER-6': 'lee' });
    expect(s.apply('lee:x:1000 jsmith_passwords.txt OKAFOR, Ana Ruiz, ruiz')).toBe('USER-6:x:1000 USER-1_passwords.txt USER-5, USER-2, USER-4');
  });

  it('learns a lower-case domain\\account only when the left side is a name it knows', () => {
    const s = new StandIns();
    s.addHost('ws1.corp.example.com');
    s.learn('whoami: corp\\jsmith, then ws1\\localadmin, then tools\\runner');
    expect(s.apply('corp\\jsmith ws1\\localadmin tools\\runner')).toBe('DOMAIN-3\\USER-1 HOST-1\\USER-2 tools\\runner');
  });

  it('does not take registry hives, folders or files for an account', () => {
    const s = new StandIns();
    s.learn('reg save HKLM\\SAM, %TEMP%\\stage-two, TEMP\\stage-two, TOOLS\\p.exe, F0\\tasks, the SAM database');
    expect(s.table()).toEqual({});
  });

  it('rewrites text that already looks like a stand-in, so it is never restored as a real name', () => {
    const s = new StandIns();
    s.addUser('jsmith');
    const sent = s.apply('created local account USER-1 for jsmith on HOST-7, user-1 untouched');
    expect(sent).toBe('created local account USER_1 for USER-1 on HOST_7, user-1 untouched');
    expect(restoreNames('The test created account USER_1; USER-1 ran it.', s.table())).toBe('The test created account USER_1; jsmith ran it.');
  });

  it('treats a host really named like a stand-in as a name', () => {
    const s = new StandIns();
    s.addHost('HOST-1');
    s.addHost('alpha');
    expect(s.apply('HOST-1 and alpha and HOST-2')).toBe('HOST-1 and HOST-2 and HOST_2');
  });

  it('reads a long text without an address in it in linear time', () => {
    const s = new StandIns();
    const started = Date.now();
    s.learn('a'.repeat(300_000));
    s.learn(`A\\${'b'.repeat(300_000)}\\`);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(s.table()).toEqual({});
  });

  it('learns user names from profile paths and leaves shared profiles alone', () => {
    const s = new StandIns();
    const text = 'C:\\Users\\m.rivera\\Downloads\\a.exe and C:\\Users\\Public\\b.exe and /home/okafor/x and /Users/fortika-test/y';
    s.learn(text);
    expect(s.apply(text)).toBe(
      'C:\\Users\\USER-1\\Downloads\\a.exe and C:\\Users\\Public\\b.exe and /home/USER-2/x and /Users/fortika-test/y',
    );
  });

  it('learns DOMAIN\\account, and leaves paths and built-in authorities alone', () => {
    const s = new StandIns();
    const text = 'user=CORP\\j.lindqvist ran C:\\F0\\tool.exe and bin\\tool.exe as NT AUTHORITY\\SYSTEM';
    s.learn(text);
    expect(s.apply(text)).toBe('user=DOMAIN-1\\USER-1 ran C:\\F0\\tool.exe and bin\\tool.exe as NT AUTHORITY\\SYSTEM');
  });

  it('replaces an email address whole', () => {
    const s = new StandIns();
    s.addUser('ana');
    const text = 'sent by ana@corp.example to ana';
    s.learn(text);
    expect(s.apply(text)).toBe('sent by EMAIL-1 to USER-1');
  });

  it('replaces a tenant id and ignores values too short to be a name', () => {
    const s = new StandIns();
    s.addTenant('7c2e9d14-5b6a-4f03-8a1e-2d9c0b7f4e61');
    s.addHost('pc');
    expect(s.apply('tenant 7C2E9D14-5B6A-4F03-8A1E-2D9C0B7F4E61 on pc')).toBe('tenant TENANT-1 on pc');
  });

  it('treats a name with pattern characters as text', () => {
    const s = new StandIns();
    s.addUser('a.b(c)');
    expect(s.apply('a.b(c) axb(c)')).toBe('USER-1 axb(c)');
  });

  it('puts the names back, and leaves a stand-in it never issued', () => {
    const s = new StandIns();
    s.addHost('WS-014.corp.example');
    const table = s.table();
    expect(table).toEqual({ 'HOST-1': 'WS-014', 'DOMAIN-1': 'corp.example' });
    expect(restoreNames('HOST-1 stopped; HOST-9 unknown; toString-1', table)).toBe('WS-014 stopped; HOST-9 unknown; toString-1');
  });

  it('puts back every name it replaced, also one that touches an underscore or a hyphen', () => {
    const s = new StandIns();
    s.addHost('ws-014');
    s.addUser('jsmith');
    const original = 'C:\\Users\\jsmith\\jsmith_notes.txt on ws-014_backup and ws-014-old';
    const sent = s.apply(original);
    expect(sent).toBe('C:\\Users\\USER-1\\USER-1_notes.txt on HOST-1_backup and HOST-1-old');
    expect(restoreNames(sent, s.table())).toBe(original);
  });

  it('restores no part of a longer word or number', () => {
    const table = { 'HOST-1': 'WS-014', 'USER-1': 'jsmith' };
    expect(restoreNames('HOST-12 XHOST-1 HOST-1x USER-10 MYUSER-1', table)).toBe('HOST-12 XHOST-1 HOST-1x USER-10 MYUSER-1');
  });

  it('still never turns the test\'s own stand-in-shaped words into a name', () => {
    const s = new StandIns();
    s.addUser('jsmith');
    // The test's own `USER-1` is rewritten before sending, so nothing that comes back in that shape is its.
    const sent = s.apply('created USER-1_tmp and USER-1 for jsmith');
    expect(sent).toBe('created USER_1_tmp and USER_1 for USER-1');
    expect(restoreNames(sent, s.table())).toBe('created USER_1_tmp and USER_1 for jsmith');
  });
});
