'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { namedAsPicture } = require('../../src/lib/open-file');
const { isRemotePath } = require('../../src/lib/path-confine');

test('a picture is named for its own format', () => {
  assert.equal(namedAsPicture('/a/shot.PNG', 'png'), true);
  assert.equal(namedAsPicture('/a/shot.jpg', 'jpeg'), true);
  assert.equal(namedAsPicture('/a/shot.html', 'gif'), false);
  assert.equal(namedAsPicture('/a/shot.png', 'gif'), false);
  assert.equal(namedAsPicture('/a/shot', undefined), false);
});

test('a Windows network or device path outside the folder is remote', () => {
  const remote = (base, name) => isRemotePath(base, name, 'win32');
  for (const name of ['\\\\host\\share\\a.png', '//host/share/a.png', '\\/host/share/a.png', '\\\\?\\UNC\\host\\share\\a.png', '\\\\.\\pipe\\a']) {
    assert.equal(remote('C:\\work', name), true, name);
  }
  assert.equal(remote('C:\\work', 'img\\a.png'), false);
  assert.equal(remote('C:\\work', 'D:\\shots\\a.png'), false);
  assert.equal(remote('\\\\wsl$\\Ubuntu\\work', 'img\\a.png'), false);
  assert.equal(remote('\\\\wsl$\\Ubuntu\\work', '\\\\WSL$\\ubuntu\\work\\a.png'), false);
  assert.equal(remote('\\\\wsl$\\Ubuntu\\work', '..\\a.png'), true);
  assert.equal(isRemotePath('/work', '//host/a.png', 'linux'), false);
});
