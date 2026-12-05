# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.2.6] - 2026-12-03

### Fixed

- 通知与消息 API 的运行成本改按运行开始到最终结算期间 Pi 已入账的增量计算，包含该区间内的重试与压缩恢复。结算后才入账的费用不回填已发出的通知；未知运行成本不会被显示成零。
- 消息 API 的会话成本使用与 Pi `/session` 相同的统计口径，包含已记账的历史和独立用量，重载插件或恢复会话不会再从零开始统计。
