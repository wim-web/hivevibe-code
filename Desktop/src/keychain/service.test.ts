import { expect, it, vi } from "vitest";
import { keychainService, notFound } from "./protocol";
import { connect } from "./service";

function fixture() {
  return {
    copyMatching: vi.fn().mockReturnValue({status: 0, value: "fixture"}),
    update: vi.fn().mockReturnValue(0),
    add: vi.fn().mockReturnValue(0),
    remove: vi.fn().mockReturnValue(notFound),
  };
}
const query = {service: keychainService, account: "local:テスト"};
const read = JSON.stringify({...query, op: "get"});
const write = JSON.stringify({...query, op: "set", value: "更新"});

it("requires a fresh handshake per XPC peer and rejects invalid requests before contacting Security", () => {
  const api = fixture();
  const first = connect(api);
  expect(first(read).status).not.toBe(0);
  expect(first("hello")).toEqual({status: 0});
  expect(first("invalid")).toEqual({status: -50});
  expect(first(JSON.stringify({...query, service: "other", op: "get"}))).toEqual({status: -50});
  expect(connect(api)(read).status).not.toBe(0);
  expect(api.copyMatching).not.toHaveBeenCalled();
  expect(first(read)).toEqual({status: 0, value: "fixture"});
  expect(api.copyMatching).toHaveBeenCalledWith(query.service, query.account);
});

it("adds only missing items, propagates denials and permits repeated deletion", () => {
  const api = fixture();
  const dispatch = connect(api);
  dispatch("hello");
  expect(dispatch(write).status).toBe(0);
  api.update.mockReturnValueOnce(-25293);
  expect(dispatch(write).status).toBe(-25293);
  expect(api.add).not.toHaveBeenCalled();
  api.update.mockReturnValueOnce(notFound);
  expect(dispatch(write).status).toBe(0);
  expect(api.add).toHaveBeenCalledWith(query.service, query.account, "更新");
  expect(dispatch(JSON.stringify({...query, op: "remove"})).status).toBe(0);
});
