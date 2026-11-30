/**
 * Wire types shared by the API and the web client.
 *
 * Runtime dependency: @sinclair/typebox (schema constructors). It is
 * DOM-free and Bun-free, so the Bun server, the Vite bundle and the tests can
 * all import this module.
 */

export * from "./config";
export * from "./constants";
export * from "./contract";
export * from "./errors";
export * from "./health";
