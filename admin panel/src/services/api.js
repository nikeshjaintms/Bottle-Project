import axios from "axios";

const API = axios.create({
  baseURL: import.meta.env.VITE_API_URL || "https://application.shayonaglass.com/api",
  withCredentials: true
});

let isRedirecting401 = false;

API.interceptors.response.use(
  (response) => response,
  (error) => {
    if (axios.isCancel(error) || error?.code === "ERR_CANCELED") {
      return Promise.reject(error);
    }
    if (error.response && error.response.status === 401) {
      // Token expired or invalid
      localStorage.removeItem("user");
      if (!isRedirecting401 && window.location.pathname !== "/login") {
        isRedirecting401 = true;
        window.location.href = "/login";
      }
    }
    return Promise.reject(error);
  }
);

export default API;