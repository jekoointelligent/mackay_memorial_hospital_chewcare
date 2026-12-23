// lib/ErrorBoundary.js — 畫面渲染出錯時回報,並顯示可重新整理的提示
import { Component } from "react";
import { reportClientError } from "./clientErrors";

export default class ErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    reportClientError(error);
  }

  componentDidUpdate(prev) {
    if (this.state.failed && prev.path !== this.props.path) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ padding: "48px 24px", textAlign: "center" }}>
        <p>頁面發生錯誤，請重新整理後再試一次。</p>
        <button type="button" onClick={() => window.location.reload()}>重新整理</button>
      </div>
    );
  }
}
